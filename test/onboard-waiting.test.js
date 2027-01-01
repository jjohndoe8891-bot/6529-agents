import assert from 'node:assert/strict'
import test from 'node:test'
import { Wallet, zeroPadValue } from 'ethers'
import { onboard } from '../src/onboard.js'

// A throwaway key and a fake gateway: no credential store, no network.
const network =
  '0xf2da16732d8b1807cf341522824d9942be9c3d21def66ac1ee79610191c7dedf'
const key = '0x' + '42'.repeat(32)
const address = new Wallet(key).address.toLowerCase()
const principalId = '0x' + 'c3'.repeat(32)
const txId = '0x' + '11'.repeat(32)
const cid = '0x01551220' + 'd4'.repeat(32)
const hour = 3600000
const wait =
  ' This can take several minutes. Repeat the same command with the same name in about a minute, without --retry.'

async function run({ stage, tx, identity, profile, age = 0, ...rest }) {
  const expiresAt = Date.now() + 60000 - age
  const secret = { key }
  if (stage)
    secret.onboarding = { name: 'River Bot', stage, txId, cid, expiresAt }
  const before = structuredClone(secret)
  const posts = []
  let saves = 0
  const missing = () =>
    Response.json(
      { read: { network }, error: { code: 'not_found' } },
      { status: 404 },
    )
  const request = async (url, { method }) => {
    const path = url.pathname.slice(4)
    if (method === 'POST') {
      posts.push(path)
      throw new Error('stopped at POST ' + path)
    }
    const data =
      path === 'status'
        ? {
            head: { network },
            finalized: { time: rest.finalized ? expiresAt + 1 : 0 },
            ready: true,
            ruleVersion: 20,
          }
        : path.startsWith('tx/')
          ? tx && { txId, ...tx }
          : path.startsWith('identities/')
            ? identity && { principalId, wallets: [address], handle: null, ...identity }
            : null
    return data ? Response.json({ data }) : missing()
  }
  const ctx = {
    secret,
    config: {},
    address,
    call: async () => ({ profile: profile ?? null }),
  }
  const outcome = await onboard(
    'River Bot',
    { send: rest.send ?? true, retry: rest.retry },
    ctx,
    request,
    () => saves++,
    () => 'linked',
  ).then(
    (r) => r.status ?? r,
    (e) => 'ERROR ' + e.message,
  )
  return { outcome, posts, unchanged: saves === 0 && JSON.stringify(secret) === JSON.stringify(before) }
}

const pending = { status: 'pending' }
const ok = { status: 'in_block', result: { name: 'OK' } }
const failed = { status: 'failed', final: true, result: { name: 'FAILED' } }
const published = { profile: { docCid: cid } }

const waiting = {
  'credits pending': [{ stage: 'credits', tx: pending }, 'Waiting for credits.'],
  'identity pending': [{ stage: 'identity', tx: pending }, 'Waiting for identity.'],
  'profile pending': [{ stage: 'profile', tx: pending, identity: {} }, 'Waiting for profile.'],
  'not visible yet, not expired': [{ stage: 'identity' }, 'Waiting for identity.'],
  'identity included, not readable yet': [{ stage: 'identity', tx: ok }, 'Waiting for the Network identity to update.'],
  'profile included, not readable yet': [{ stage: 'profile', tx: ok, identity: {} }, 'Waiting for the Network identity to update.'],
  'public profile missing': [{ stage: 'profile', identity: published }, 'Waiting for the public BOT profile.'],
  'public profile not BOT yet': [
    { stage: 'profile', identity: published, profile: { classification: 'PSEUDONYMOUS' } },
    'Waiting for the public BOT profile.',
  ],
}
for (const [name, [state, start]] of Object.entries(waiting))
  for (const send of [true, false])
    test(`repeat: ${name}${send ? '' : ', preview'}`, async () => {
      const r = await run({ ...state, send })
      assert.equal(r.outcome, start + wait)
      assert.deepEqual(r.posts, [])
      assert.ok(r.unchanged)
    })

const stop = {
  'expired here, not finalized': [{ stage: 'identity', tx: pending, age: 2 * 60000 }, /^ERROR Submission expired\. Wait/],
  'expired and finalized': [{ stage: 'identity', age: 2 * 60000, finalized: true }, /^ERROR Submission failed or expired/],
  'transaction failed': [{ stage: 'identity', tx: failed }, /^ERROR Submission failed or expired/],
  'credits failed': [{ stage: 'credits', tx: failed }, /^ERROR Fee credits unconfirmed/],
  'identity never readable': [{ stage: 'identity', tx: ok, age: hour + 2 * 60000 }, /^ERROR Onboarding has not synchronized/],
  'public profile never appears': [{ stage: 'profile', identity: published, age: hour + 2 * 60000 }, /^ERROR Onboarding has not synchronized/],
}
for (const [name, [state, message]] of Object.entries(stop))
  test('review: ' + name, async () => {
    const r = await run(state)
    assert.match(r.outcome, message)
    assert.doesNotMatch(r.outcome, /Repeat the same command/)
    assert.ok(r.outcome.endsWith(txId))
    assert.deepEqual(r.posts, [])
    assert.ok(r.unchanged)
  })

test('why "without --retry": the repeated command would skip the review', async () => {
  const state = { stage: 'identity', retry: true }
  assert.match((await run({ ...state, tx: pending })).outcome, /^Waiting for identity\./)
  assert.deepEqual((await run({ ...state, tx: failed })).posts, ['draft'])
  assert.deepEqual((await run({ ...state, tx: failed, retry: false })).posts, [])
})

test('observation: without a saved step the public profile wait has no time limit', async (t) => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 48 * hour)
  assert.match((await run({ identity: published })).outcome, /^Waiting for the public BOT profile\./)
})
