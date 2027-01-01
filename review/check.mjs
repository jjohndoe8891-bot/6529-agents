// Review steps for 6529-agents#20. Run from the repo root: node review/check.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const SRC = 'src/onboard.js'
const orig = readFileSync(SRC, 'utf8')
const lf = (s) => s.replaceAll('\r\n', '\n')
const flat = (s) => lf(s).replace(/\s+/g, ' ')

// 1. Undo the three texts; what is left must be main's code.
let undone = flat(orig)
for (const [a, b] of [
  [/const waitAgain = '[^']*' \+ \(send \? '[^']*' : ''\) \+ '[^']*' /, ''],
  [/waiting\( 'Waiting for the public BOT profile\.' \+ waitAgain, \)/, "waiting( 'Waiting for the public BOT profile. Check again after finalization.', )"],
  [/'\.' \+ waitAgain\)/, "'. Check again later.')"],
  [/waiting\( 'Waiting for the Network identity to update\.' \+ waitAgain, \)/, "waiting('Waiting for the Network identity to update.')"],
]) {
  if (!a.test(undone)) console.log('NOT FOUND', String(a))
  undone = undone.replace(a, b)
}
console.log('only the three texts differ from main:', undone === flat(readFileSync('review/onboard-main.js', 'utf8')))

// 2. Break one thing at a time; the PR's own test file must notice.
const run = () => {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/onboard-waiting.test.js'], { encoding: 'utf8' })
  return { code: r.status, fail: /^# fail (\d+)/m.exec(r.stdout)?.[1], pass: /^# pass (\d+)/m.exec(r.stdout)?.[1] }
}
const cuts = {
  'control, unchanged': (s) => s,
  'line 291 loses the advice': (s) => s.replace("'.' + waitAgain)", "'.')"),
  'identity path loses the advice': (s) => s.replace("'Waiting for the Network identity to update.' + waitAgain", "'Waiting for the Network identity to update.'"),
  'public profile path loses the advice': (s) => s.replace(/'Waiting for the public BOT profile\.' \+\s+waitAgain/, "'Waiting for the public BOT profile.'"),
  'advice without "without --retry"': (s) => s.replace(', without --retry.', '.'),
  'preview names --send again': (s) => s.replace("(send ? ' and --send' : '')", "' and --send'"),
  'send mode loses --send': (s) => s.replace("(send ? ' and --send' : '')", "''"),
  'no one-hour limit': (s) => s.replace('Date.now() < prior.expiresAt + 3600000', 'true'),
  'local expiry ignored': (s) => s.replace('Date.now() <= prior.expiresAt,', 'true,'),
  'failed step restarts without --retry': (s) => s.replace('retry && (tx?.final === true || (!tx && expired))', '(tx?.final === true || (!tx && expired))'),
  'failed credits restart without --retry': (s) => s.replace('retry && (expired || tx?.final === true)', '(expired || tx?.final === true)'),
  'a stop also says repeat': (s) => s.replace("'Submission failed or expired. Review", "'Repeat the onboarding command. Submission failed or expired. Review"),
}
try {
  for (const [name, cut] of Object.entries(cuts)) {
    const s = cut(lf(orig))
    if (name !== 'control, unchanged' && s === lf(orig)) {
      console.log(name, '| NOT APPLIED')
      continue
    }
    writeFileSync(SRC, s)
    const r = run()
    console.log(name, '| exit', r.code, '| pass', r.pass, 'fail', r.fail)
  }
} finally {
  writeFileSync(SRC, orig)
}

// 3. What does a preview (no --send) say, and what would following it do?
const { onboard } = await import('../src/onboard.js')
const { Wallet } = await import('ethers')
const network = '0xf2da16732d8b1807cf341522824d9942be9c3d21def66ac1ee79610191c7dedf'
const key = '0x' + '42'.repeat(32)
const address = new Wallet(key).address.toLowerCase()
const txId = '0x' + '11'.repeat(32)
const sim = async (send, tx, prior) => {
  const posts = []
  const secret = prior ? { key, onboarding: { name: 'River Bot', stage: 'credits', txId, expiresAt: Date.now() + 60000 } } : { key }
  const request = async (url, { method }) => {
    const path = url.pathname.slice(4)
    if (method === 'POST') {
      posts.push(path)
      throw new Error('stopped at POST ' + path)
    }
    if (path === 'status') return Response.json({ data: { head: { network }, finalized: { time: 0 }, ready: true, ruleVersion: 20 } })
    if (path.startsWith('tx/')) return Response.json({ data: { txId, ...tx } })
    return Response.json({ read: { network }, error: { code: 'not_found' } }, { status: 404 })
  }
  const out = await onboard('River Bot', { send }, { secret, config: {}, address, call: async () => ({ profile: null }) }, request, () => {}, () => 'linked').then((r) => r.status, (e) => 'ERROR ' + e.message)
  return [out, posts]
}
const ok = { status: 'in_block', result: { name: 'OK' } }
console.log('preview while pending:', JSON.stringify(await sim(false, { status: 'pending' }, true)))
console.log('a minute later, preview again:', JSON.stringify(await sim(false, ok, true)))
console.log('a minute later, with --send as advised:', JSON.stringify(await sim(true, ok, true)))
