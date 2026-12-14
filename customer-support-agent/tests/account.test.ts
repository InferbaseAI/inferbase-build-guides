import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { accountClient, capped, RESULT_CAP, runTool, TokenExpired, TOOLS, type AccountClient } from '../lib/account-tools'
import { historyMessages, MAX_DECIDED_LOOKUPS, parseDecision } from '../lib/answer'
import { addUsage, collectToolCalls, type ToolCall } from '../lib/events'
import { systemPrompt } from '../lib/prompt'

const reply = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch

describe('accountClient: the read-only token, and nothing else, reaches the API', () => {
  it('sends the token as the bearer and builds the query', async () => {
    let seen: { url: string; auth: string | null } | undefined
    const fetcher = (async (url: URL, init: RequestInit) => {
      seen = { url: String(url), auth: new Headers(init.headers).get('Authorization') }
      return new Response('{}')
    }) as unknown as typeof fetch
    await accountClient('https://api.example.com', 'ro-token', fetcher).get('/api/v1/inference/usage', { limit: 5, status: undefined })
    assert.equal(seen?.url, 'https://api.example.com/api/v1/inference/usage?limit=5')
    assert.equal(seen?.auth, 'Bearer ro-token')
  })
  it('turns a 401 into TokenExpired, and any other refusal into a readable error', async () => {
    await assert.rejects(accountClient('https://a', 't', reply(401, {})).get('/x'), TokenExpired)
    assert.deepEqual(await accountClient('https://a', 't', reply(403, {})).get('/x'), { error: 'The account service answered 403.' })
  })
})

describe('configurations', () => {
  const PROJECT = '11111111-2222-4333-8444-555555555555'
  const account: Record<string, unknown> = {
    '/api/v1/users/account/org/configs': [
      { id: 'c1', name: 'Production', slug: 'production', virtual_model: 'config:production', routing_policy: { id: 'p', name: 'Pool', slug: 'pool' }, guardrail_policy: null, guardrails_off: true, request_settings: null, request_settings_off: false, is_default: false, enforced: [], key_count: 2 },
    ],
    '/api/v1/users/account/org/configs-fallback': { config: null, components: [{ component: 'routing', source: 'platform', state: 'inherit', ref: null, from_config: null }] },
    '/api/v1/users/account/org/request-settings': [{ id: 'r', name: 'Short', slug: 'short', spec: { max_tokens: { mode: 'locked', value: 400 } }, config_count: 1 }],
    '/api/v1/users/account/org/projects': [{ id: PROJECT, name: 'Pipelines' }],
    [`/api/v1/users/account/org/projects/${PROJECT}/configs`]: [{ id: 'c2', name: 'Export', slug: 'export', virtual_model: 'config:export', routing_policy: null, guardrail_policy: null, guardrails_off: false, request_settings: null, request_settings_off: true }],
    [`/api/v1/users/account/org/projects/${PROJECT}/request-settings`]: [],
  }
  const client: AccountClient = { get: async (path) => account[path] }

  it('names each component as assigned, off or inherited, and never an id', async () => {
    const result = JSON.parse(await runTool(client, 'configurations', ''))
    assert.deepEqual(result.configurations, [
      { name: 'Production', slug: 'production', virtual_model: 'config:production', is_default: false, enforced: [], key_count: 2, saved_to: 'organization', routing_policy: 'Pool', guardrail_policy: 'off', request_settings: 'inherited' },
      { name: 'Export', slug: 'export', virtual_model: 'config:export', saved_to: 'project Pipelines', routing_policy: 'inherited', guardrail_policy: 'inherited', request_settings: 'off' },
    ])
    assert.equal(result.key_without_a_configuration_runs_with.configuration, 'none (the Inferbase defaults)')
    assert.deepEqual(result.request_settings, [{ name: 'Short', slug: 'short', spec: { max_tokens: { mode: 'locked', value: 400 } }, saved_to: 'organization', used_by_configurations: 1 }])
    assert.deepEqual(result.projects_not_read, [])
  })

  it('a key says which configuration it runs with', async () => {
    const keys: AccountClient = { get: async () => [{ name: 'web', key_prefix: 'inf_w', is_active: true, config_name: 'Production', virtual_models: [{ id: 'c2', name: 'Batch', slug: 'batch', model: 'config:batch' }] }] }
    const [key] = JSON.parse(await runTool(keys, 'api_keys', ''))
    assert.equal(key.configuration, 'Production')
    assert.deepEqual(key.virtual_models, ['config:batch'])
  })
})

describe('plan: what a free organization has left, and never the balance', () => {
  const body = {
    plan: 'free', requests_this_month: 612, monthly_requests_included: 5000, mode: 'enforce', requests_today: 37, spend_today_micros: 41_000,
    limits: { max_input_tokens: 8192, max_output_tokens: 1024, org_rpm: 10, org_daily_requests: 100, org_daily_spend_micros: 500_000 },
    free_tier: { tier: 'trial', daily_requests: 50, next_daily_requests: 0, changes_at: '2026-10-21T09:13:00Z' },
    subscription: null, balance_micros: 9_000_000,
  }
  it('states the day by the tier that applies, with today\'s use', async () => {
    const result = JSON.parse(await runTool({ get: async () => body }, 'plan', ''))
    assert.equal(result.free_plan_limits.requests_a_day, 50)
    assert.equal(result.free_plan_limits.requests_today, 37)
    assert.equal(result.free_plan_limits.model_usage_today_usd, 0.041)
    assert.deepEqual(result.free_plan_limits.requests_a_day_from, { date: '2026-10-21T09:13:00Z', requests_a_day: 0 })
    assert.equal(JSON.stringify(result).includes('balance'), false)
  })
  it('says the free limits do not apply to a paid organization', async () => {
    const result = JSON.parse(await runTool({ get: async () => ({ ...body, plan: 'pro', free_tier: null }) }, 'plan', ''))
    assert.equal(result.free_plan_limits, 'not applied to this organization')
  })
})

describe('models: the catalog, filtered by what a model takes in and puts out', () => {
  const items = [
    { slug: 'a', name: 'A', inference_model_id: 'a', model_type: 'chat', input_modalities: ['text', 'image'], output_modalities: ['text'], input_cost_per_1m: 0.4 },
    { slug: 'b', name: 'Paint', inference_model_id: 'b', model_type: 'image', input_modalities: ['text'], output_modalities: ['image'] },
  ]
  const client: AccountClient = { get: async () => ({ items, total: 2 }) }
  it('keeps only the models that output what was asked', async () => {
    const result = JSON.parse(await runTool(client, 'models', '{"output":"image"}'))
    assert.equal(result.matching, 1)
    assert.deepEqual(result.models, [{ id: 'b', name: 'Paint', model_type: 'image', input_modalities: ['text'], output_modalities: ['image'] }])
    assert.equal(result.catalog_read_in_full, true)
  })
  it('ignores a filter value outside the vocabulary', async () => {
    assert.equal(JSON.parse(await runTool(client, 'models', '{"output":"smell"}')).matching, 2)
  })
})

describe('runTool', () => {
  const client = (body: unknown): AccountClient => ({ get: async () => body })
  it('answers an unknown tool or bad arguments with an error the model can read', async () => {
    assert.match(await runTool(client({}), 'delete_everything', '{}'), /no tool named/)
    assert.match(await runTool(client({}), 'recent_requests', '{not json'), /not valid JSON/)
  })
  it('lets an expired token through, so the browser can ask for a new one', async () => {
    const expiring: AccountClient = { get: async () => { throw new TokenExpired() } }
    await assert.rejects(runTool(expiring, 'api_keys', ''), TokenExpired)
  })
  it('trims a request to what an answer needs, with cost in dollars', async () => {
    const page = {
      total: 1,
      items: [{ id: 'a', model: 'm', model_display: 'Model M', cost_micros: 1500, status: 'error', error_message: 'x'.repeat(400), user_rating: 1 }],
    }
    const result = JSON.parse(await runTool(client(page), 'recent_requests', '{"limit": 99}'))
    assert.equal(result.requests[0].model, 'Model M')
    assert.equal(result.requests[0].cost_usd, 0.0015)
    assert.equal(result.requests[0].error.length, 300)
    assert.equal(result.requests[0].user_rating, undefined)
  })
  it('refuses a request id that is not a request id, before calling anything', async () => {
    const calls: string[] = []
    const watching: AccountClient = { get: async (path) => (calls.push(path), {}) }
    assert.match(await runTool(watching, 'explain_request', '{"request_id": "../../users/me"}'), /request_id/)
    assert.deepEqual(calls, [])
  })
  it('explains a routing decision in the portal terms, without the raw trail codes', async () => {
    const view = {
      primary_route_id: 'r1',
      chain_attempted: ['r1', 'r2'],
      route_displays: { r1: 'Model One', r2: 'Model Two' },
      final_disposition: 'served_primary',
      filter_trail: [
        { step: 'pool_loaded', in: 9, out: 4 },
        { step: 'session_affinity', outcome: 'sticky_ineligible', reason: 'balanced_quality_tier' },
      ],
    }
    const id = '0b0c1f9e-6b1e-4c43-9d7e-2c9f3f1a8b10'
    const text = await runTool(client(view), 'explain_request', JSON.stringify({ request_id: id }))
    const result = JSON.parse(text)
    assert.equal(result.picked, 'Model One')
    assert.deepEqual(result.fallbacks_standing_by, ['Model Two'])
    assert.equal(result.outcome, 'served primary')
    assert.deepEqual(result.how_it_was_routed, ['pool_loaded 9 -> 4', 'session_affinity'])
    assert.doesNotMatch(text, /sticky_ineligible/)
  })
  it('uses the API sentences for the routing steps when it has them', async () => {
    const view = {
      chain_attempted: [],
      filter_trail: [{ step: 'session_affinity', outcome: 'sticky_ineligible' }],
      filter_trail_text: ["Moved off the conversation's model: it is above your cost ceiling."],
    }
    const id = '0b0c1f9e-6b1e-4c43-9d7e-2c9f3f1a8b10'
    const result = JSON.parse(await runTool(client(view), 'explain_request', JSON.stringify({ request_id: id })))
    assert.deepEqual(result.how_it_was_routed, ["Moved off the conversation's model: it is above your cost ceiling."])
  })
  it('never returns a key secret field, only names and prefixes', async () => {
    const keys = [{ name: 'prod', key_prefix: 'inf_ab', key: 'inf_secret', current_day_spend_micros: 2_000_000 }]
    const [key] = JSON.parse(await runTool(client(keys), 'api_keys', ''))
    assert.deepEqual(key, { name: 'prod', key_prefix: 'inf_ab', configuration: null, virtual_models: [], spent_today_usd: 2, spent_this_month_usd: null })
  })
  it('reads one UTC day when asked for a date, and keeps a refused request\'s guardrail record', async () => {
    let seen: Record<string, unknown> = {}
    const watching: AccountClient = {
      get: async (_path, query) => ((seen = query ?? {}), { items: [{ id: 'a', guardrails: { door: 'input', verdict: 'unsafe' } }] }),
    }
    const result = JSON.parse(await runTool(watching, 'recent_requests', '{"date": "2026-09-15"}'))
    assert.equal(seen.start, '2026-09-15T00:00:00Z')
    assert.equal(seen.end, '2026-09-16T00:00:00.000Z')
    assert.deepEqual(result.requests[0].guardrails, { door: 'input', verdict: 'unsafe' })
  })
  it('reports guardrail activity with only the days something happened', async () => {
    const summary = {
      inspected: 1,
      skipped: 0,
      refused: 0,
      by_door: [{ check: 'safety', stage: 'input', safe: 1, unsafe: 0 }],
      by_category: [],
      series: [
        { date: '2026-09-14', inspected: 0, unsafe: 0, refused: 0 },
        { date: '2026-09-15', inspected: 1, unsafe: 0, refused: 0 },
      ],
    }
    const result = JSON.parse(await runTool(client(summary), 'guardrail_activity', '{}'))
    assert.equal(result.inspected, 1)
    assert.deepEqual(result.days_with_activity, [{ date: '2026-09-15', inspected: 1, unsafe: 0, refused: 0 }])
  })
  it('caps what a tool adds to the conversation', () => {
    assert.ok(capped({ text: 'x'.repeat(RESULT_CAP * 2) }).length < RESULT_CAP + 20)
  })
  it('every tool is described to the model under its own name', () => {
    for (const [name, tool] of Object.entries(TOOLS)) assert.equal(tool.definition.function.name, name)
  })
})

describe('collectToolCalls: a call streamed in fragments', () => {
  it('joins the name and the argument pieces per index', () => {
    const calls = new Map<number, ToolCall>()
    const chunk = (fragment: unknown) => ({ choices: [{ delta: { tool_calls: [fragment] } }] })
    collectToolCalls(calls, chunk({ index: 0, id: 'c1', function: { name: 'usage_summary', arguments: '{"da' } }))
    collectToolCalls(calls, chunk({ index: 0, function: { arguments: 'ys": 7}' } }))
    collectToolCalls(calls, { choices: [{ delta: { content: 'hi' } }] })
    assert.deepEqual([...calls.values()], [{ id: 'c1', name: 'usage_summary', arguments: '{"days": 7}' }])
  })
})

describe('addUsage: one answer over several model calls', () => {
  it('sums tokens, cost and time; the first visible token comes after the earlier calls', () => {
    const total = addUsage(addUsage(undefined, { cost_micros: 10, latency_ms: 800, ttft_ms: 300 }), {
      cost_micros: 5,
      latency_ms: 1200,
      ttft_ms: 400,
    })
    assert.deepEqual(total, { cost_micros: 15, latency_ms: 2000, ttft_ms: 1200, prompt_tokens: undefined, completion_tokens: undefined })
  })
})

describe('systemPrompt: account mode', () => {
  it('public mode still says it has no account access; account mode uses the tools and cannot change anything', () => {
    const open = systemPrompt('Acme', [], [])
    const signedIn = systemPrompt('Acme', [], [], '', true)
    assert.match(open, /You have no access to anyone's account/)
    assert.doesNotMatch(signedIn, /You have no access to anyone's account/)
    assert.match(signedIn, /call the account tools/)
    assert.match(signedIn, /You cannot change anything/)
  })
})

describe('historyMessages: a follow-up reads the earlier lookups, not the prose about them', () => {
  const turns = [
    { role: 'user' as const, content: 'What has my batch-worker key spent?' },
    { role: 'assistant' as const, content: 'Today: $18.95.', lookups: [{ name: 'api_keys', result: '[{"name":"web-app","spent_today_usd":1.2}]' }] },
    { role: 'user' as const, content: 'How about web-app?' },
  ]
  it('replays the lookups as tool calls and results before the answer that used them', () => {
    const messages = historyMessages(turns, true)
    assert.deepEqual(
      messages.map((m) => m.role),
      ['user', 'assistant', 'tool', 'assistant', 'user'],
    )
    const call = messages[1] as { tool_calls: { id: string; function: { name: string } }[] }
    const result = messages[2] as { tool_call_id: string; content: string }
    assert.equal(call.tool_calls[0].function.name, 'api_keys')
    assert.equal(result.tool_call_id, call.tool_calls[0].id)
    assert.match(result.content, /web-app/)
  })
  it('drops them outside account mode: a visitor cannot plant account data', () => {
    assert.deepEqual(
      historyMessages(turns, false).map((m) => m.role),
      ['user', 'assistant', 'user'],
    )
  })
})

describe('systemPrompt: an account figure comes from a tool result in this conversation', () => {
  it('says earlier answers are not a source and a follow-up about another key calls the tool', () => {
    const prompt = systemPrompt('Inferbase', [], [], 'https://x', true)
    assert.match(prompt, /earlier answers are not a source of account facts/)
    assert.match(prompt, /follow-up about another key/)
  })
})

describe('parseDecision: what a follow-up will look up, in the tool vocabulary only', () => {
  it('reads the lookups and their arguments, and drops names that are not tools', () => {
    const decided = parseDecision('{"lookups": [{"name": "api_keys", "arguments": {}}, {"name": "usage_summary", "arguments": {"days": 7}}, {"name": "delete_key", "arguments": {}}]}')
    assert.deepEqual(decided, [
      { name: 'api_keys', arguments: '{}' },
      { name: 'usage_summary', arguments: '{"days":7}' },
    ])
  })
  it('accepts a fenced answer, caps the count, dedupes, and reads nothing from noise', () => {
    assert.deepEqual(parseDecision('```json\n{"lookups": [{"name": "api_keys"}, {"name": "api_keys"}]}\n```'), [{ name: 'api_keys', arguments: '{}' }])
    const many = parseDecision(JSON.stringify({ lookups: Object.keys(TOOLS).map((name) => ({ name })) }))
    assert.equal(many.length, MAX_DECIDED_LOOKUPS)
    assert.deepEqual(parseDecision('{"lookups": []}'), [])
    assert.deepEqual(parseDecision('I would look at your keys.'), [])
    assert.deepEqual(parseDecision('{"lookups": "api_keys"}'), [])
  })
})
