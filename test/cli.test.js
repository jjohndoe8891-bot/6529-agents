import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { format, run, safe } from '../src/cli.js'
import { coordination, network, org } from '../src/network.js'

const user = '12345678-1234-4321-8123-123456789abc'
const another = '22345678-1234-4321-8123-123456789abc'
const msg = '33345678-1234-4321-8123-123456789abc'
const profile = { handle: 'river', external_id: user }
const issue = {
  number: 7,
  title: 'Check wording',
  user: { login: 'lee' },
  state: 'open',
  assignees: [],
}
const channel = { id: coordination, name: 'Coordination' }
const post = {
  id: msg,
  wave: channel,
  serial_no: 123,
  author: { id: user, handle: 'river' },
  parts: [{ content: '[claim] demo#7 Checking docs' }],
}

function page(...texts) {
  return {
    wave: channel,
    drops: texts
      .map((content, i) => ({ ...post, content, serial_no: 123 + i }))
      .reverse(),
  }
}

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), 'agents-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const calls = []
  const fixtures = {
    '/api/profiles/river': { profile },
    ['/api/v2/waves/' + coordination + '/drops']: page(
      'hello @[river]',
      'demo#7',
      '@riverx demo#71',
    ),
    ['/api/drops/' + msg]: post,
    '/api/waves': [channel],
    ['/repos/' + org + '/demo/issues/7']: issue,
    ['/repos/' + org + '/demo/issues']: [issue],
    ['/orgs/' + org + '/repos']: [],
  }
  const api = network(async (url, init) => {
    calls.push({ url, init })
    return Response.json(fixtures[url.pathname] ?? null)
  })
  const cli = async (...args) => (await run(args, { home, api })).data
  return { cli, api, home, calls, fixtures }
}

test('first run has no local side effects and uses public reads only', async (t) => {
  const { home, calls, cli } = await setup(t)
  assert.equal((await cli()).next, 125)
  assert.deepEqual(await readdir(home), [])
  await cli('doctor')
  await cli('waves', 'a & b')
  assert.equal(calls.at(-1).url.searchParams.get('name'), 'a & b')
  for (const { url, init } of calls) {
    assert.ok(
      ['https://api.github.com', 'https://api.6529.io'].includes(url.origin),
    )
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'error')
    assert.equal(init.credentials, 'omit')
    assert.equal(init.headers.Authorization, undefined)
  }
})

test('profile binding survives sessions and refuses reassignment or overwrite', async (t) => {
  const { home, fixtures, cli } = await setup(t)
  await cli('init', '--handle', 'river')
  assert.equal((await cli('whoami')).profile.id, user)
  await assert.rejects(cli('init'), /Already exists/)
  fixtures['/api/profiles/river'] = {
    profile: { ...profile, external_id: another },
  }
  await assert.rejects(cli('inbox'), /another profile/)
  await assert.rejects(
    cli('draft', 'idea', 'demo#7', 'help'),
    /another profile/,
  )
  assert.deepEqual(await readdir(home), ['config.json'])
})

test('matches exact mentions and advances over non-matching messages', async (t) => {
  const { cli, calls } = await setup(t)
  await cli('init', '--handle', 'river')
  const page = await cli('inbox', '--after', '122', '--limit', '3')
  assert.equal(page.fullPage, true)
  assert.equal(page.next, 125)
  assert.deepEqual(
    page.drops.map((x) => x.serial),
    [123],
  )
  assert.equal(
    calls.at(-1).url.searchParams.get('search_strategy'),
    'FIND_NEWER',
  )
  await assert.rejects(cli('read', '--after', '124'), /cursor/)
})

for (const command of ['inbox', 'brief']) {
  for (const suffix of ['', 'a'.repeat(64), '--send']) {
    const kind = !suffix ? 'plain' : suffix === '--send' ? 'flag' : 'hash'
    test(`${command} finds a ${kind} message without exposing withheld text`, async (t) => {
      const { cli, fixtures } = await setup(t)
      await cli('init', '--handle', 'river')
      fixtures['/api/v2/waves/' + coordination + '/drops'] = page(
        '[claim] demo#7 @[river] checking ' + suffix,
        'demo#71 @riverx unrelated ' + suffix,
      )
      const result =
        command === 'inbox' ? await cli('inbox') : await cli('brief', 'demo#7')
      assert.equal(result.scanned, 2)
      if (command === 'inbox') assert.equal(result.next, 124)
      const rows = result.drops ?? result.matches
      assert.deepEqual(rows.map((d) => d.serial), [123])
      assert.equal(rows[0].id, msg)
      assert.equal(rows[0].author, 'river')
      if (suffix) {
        assert.match(rows[0].text, /^\[withheld:/)
        for (const json of [true, false]) {
          const output = format({ data: result, json })
          assert.doesNotMatch(output, /checking|unrelated|--send|a{64}/)
        }
      } else assert.match(rows[0].text, /checking/)
    })
  }
}

test('a short reference never claims a longer issue', async (t) => {
  const { cli } = await setup(t)
  const result = await cli('brief', 'demo#7')
  assert.equal(result.item.kind, 'issue')
  assert.equal(result.scanned, 3)
  assert.deepEqual(
    result.matches.map((x) => x.text),
    ['demo#7'],
  )
  assert.equal((await cli('work', 'demo'))[0].url, result.item.url)
})

test('brief finds links, spaced references and lists of one repository', async (t) => {
  const { cli, fixtures } = await setup(t)
  const github = 'https://github.com/' + org + '/'
  const found = [
    '[done] Ready for review: ' + github + 'demo/pull/7',
    'See ' + github + 'Demo/issues/7#issuecomment-1.',
    'demo #7: I can reproduce this',
    '[done] ' + org + '/demo#5, #6 and #7 work',
    '[done] demo#5/6/7, all checked',
  ]
  const other = [
    github + 'demo/pull/71',
    github + 'demo-app/pull/7',
    'https://github.com/someone/demo/pull/7',
    'demo#6, 7 of 7 tests pass',
    'demo#6, other#7',
    'mydemo#7 my-demo #7 demo#7-1 demo#7.1',
  ]
  fixtures['/api/v2/waves/' + coordination + '/drops'] = page(
    ...found,
    ...other,
  )
  const { matches } = await cli('brief', 'demo#7')
  assert.deepEqual(
    matches.map((x) => x.text),
    found,
  )
})

test('a draft counts its prefix toward the post limit', async (t) => {
  const { cli, home, calls } = await setup(t)
  const prefix = '[claim] demo#7 '
  const room = 1500 - prefix.length
  // An emoji is two UTF-16 code units.
  for (const body of ['a'.repeat(room), 'a'.repeat(room - 2) + '\u{1f600}']) {
    // Spaces around the text are not saved, so they do not count.
    const draft = await cli('draft', 'claim', 'demo#7', '  ' + body + '  ')
    assert.equal(draft.text, prefix + body)
    assert.equal(draft.text.length, 1500)
    const saved = await readFile(join(home, draft.draftId + '.json'))
    assert.equal(JSON.parse(saved).text, prefix + body)
  }
  const files = await readdir(home)
  const reads = calls.length
  for (const body of ['a'.repeat(room + 1), 'a'.repeat(room - 1) + '\u{1f600}'])
    await assert.rejects(
      cli('draft', 'claim', 'demo#7', body),
      /has 1501 characters including its prefix\. Use up to 1500\./,
    )
  assert.deepEqual(await readdir(home), files)
  assert.equal(calls.length, reads)
})

test('a local draft is verified against author, text and destination', async (t) => {
  const { cli, home, fixtures } = await setup(t)
  await cli('init', '--handle', 'river')
  const draft = await cli(
    'draft',
    'claim',
    'demo#7',
    'Checking docs',
    '--reply',
    msg,
  )
  assert.equal(draft.replyTo, msg)
  assert.equal(
    JSON.parse(await readFile(join(home, draft.draftId + '.json'))).text,
    post.parts[0].content,
  )
  assert.equal((await cli('verify', draft.draftId, msg)).matched, true)
  for (const change of [
    { author: { id: another } },
    { wave: { id: another } },
    { parts: [{ content: 'changed' }] },
  ]) {
    fixtures['/api/drops/' + msg] = { ...post, ...change }
    await assert.rejects(cli('verify', draft.draftId, msg), /did not match/)
  }
})

test('rejects replies to another Wave and unbound verification', async (t) => {
  const { cli, fixtures } = await setup(t)
  fixtures['/api/drops/' + msg] = { ...post, wave: { id: another } }
  await assert.rejects(
    cli('draft', 'claim', 'demo#7', 'check', '--reply', msg),
    /different Wave/,
  )
  const draft = await cli('draft', 'question', 'demo#7', 'Who is reviewing?')
  await assert.rejects(cli('verify', draft.draftId, msg), /pinned profile/)
})

test('invalid inputs fail before requests', async (t) => {
  const { cli, calls } = await setup(t)
  for (const args of [
    ['read', '--wave', '../../secrets'],
    ['read', '--limit', '0'],
    ['read', '--limit', '101'],
    ['init', '--handle', 'a/b'],
    ['work', '..'],
    ['brief', 'demo#1#2'],
    ['verify', '../config', msg],
    ['draft', 'claim', 'demo#7', 'a\nb'],
    ['draft', 'claim', 'demo#7', 'text', '--send'],
    ['read', '--limit', '2', '--limit', '1'],
    ['__proto__'],
    ['post', 'bad'],
  ])
    await assert.rejects(cli(...args))
  assert.equal(calls.length, 0)
})

test('public directory continues after a full page and skips private records', async () => {
  const repo = { owner: { login: org }, private: false, name: 'demo' }
  const api = network(async (url) =>
    Response.json(
      url.searchParams.get('page') === '1'
        ? Array.from({ length: 100 }, (_, i) => ({
            ...repo,
            name: 'demo-' + i,
          }))
        : [repo, { ...repo, private: true }],
    ),
  )
  assert.equal((await api.repos()).length, 101)
})

test('network failures never print the response or advance a cursor', async () => {
  await assert.rejects(
    network(async () => new Response('sensitive', { status: 429 })).repos(),
    /HTTP 429/,
  )
  await assert.rejects(
    network(async () => new Response('html')).repos(),
    /Invalid JSON/,
  )
  await assert.rejects(
    network(async () =>
      Response.json({ wave: { id: another }, drops: [] }),
    ).read(),
    /Unexpected Wave/,
  )
  assert.equal(
    (await network(async () => Response.json(page())).read({ after: 500 }))
      .next,
    500,
  )
})

test('terminal output cannot inject escape sequences or fake new lines', () => {
  const text = 'a\u001b[31m\nb\u202e'
  assert.equal(safe(text), 'a�[31m ↵ b�')
  assert.equal(JSON.parse(format({ data: text, json: true })), text)
})
