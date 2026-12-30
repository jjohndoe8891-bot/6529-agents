import { randomUUID, createHash } from 'node:crypto'
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { checkOutgoing, reserve } from './guard.js'
import { Wallet } from 'ethers'
import { onboard } from './onboard.js'
import { credential, probe } from './credentials.js'
import { AgentError, check } from './errors.js'
import { login, service } from './session.js'
import {
  buildGrant,
  grantDomain,
  grantTypes,
  newDevice,
  signChat,
} from './signing.js'
import { id, waveUrl } from './network.js'

async function writeState(path, state) {
  const tmp = path + '.' + randomUUID()
  await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', {
    mode: 0o600,
    flag: 'wx',
  })
  await rename(tmp, path)
}

async function locked(home, operation) {
  await mkdir(home, { recursive: true, mode: 0o700 })
  const lock = join(home, 'agent.lock')
  try {
    await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch {
    throw new AgentError(
      'Agent home busy or unavailable. Check agent.lock before continuing.',
    )
  }
  try {
    return await operation()
  } finally {
    await unlink(lock)
  }
}

function storeSecret(entry, value) {
  const encoded = JSON.stringify(value)
  entry.put(encoded)
  check(
    entry.get() === encoded,
    'Could not verify the saved credential. Stop and check your OS store.',
  )
}

async function create(home, wave, store) {
  const file = join(home, 'config.json')
  try {
    await readFile(file)
    throw new AgentError(
      'This home already has a configuration. Use a fresh AGENTS6529_HOME.',
    )
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  probe(store)
  const wallet = Wallet.createRandom()
  const address = wallet.address.toLowerCase()
  const ref = randomUUID()
  const entry = store(ref)
  check(entry.get() === null, 'Credential already exists.')
  // Write the public reference first. A failed vault write must never
  // silently replace a wallet on the next attempt.
  await writeFile(
    file,
    JSON.stringify({ wave, profile: null, agent: { ref, address } }, null, 2) +
      '\n',
    { flag: 'wx', mode: 0o600 },
  )
  storeSecret(entry, {
    key: wallet.privateKey,
    profile: null,
    device: null,
    waves: [wave],
    attempts: [],
  })
  return {
    address,
    classification: 'BOT',
    status: 'Local wallet saved. No public account created.',
    next: 'node . onboard "Your Name Bot"',
  }
}

// A new BOT has a wallet-based handle. It can later get a regular name or a
// T- name with 8–13 characters after the prefix.
function validHandle(name, address) {
  return (
    name === 'id-' + address ||
    /^(?:[a-z0-9_]{3,15}|t-[a-z0-9_]{8,13})$/i.test(name)
  )
}

async function register(name, send, ctx) {
  const { config, secret, call, entry, address, home } = ctx
  check(
    validHandle(name, address),
    'Use 3–15 letters, digits or underscores, a T- name, or id- followed by this wallet address.',
  )
  const prior = config.profile
  if (prior) {
    // Relink only this wallet's own profile, and only after a rename.
    const { profile: own } = await call('profiles/' + address)
    check(
      name !== prior.handle &&
        own?.handle === name &&
        own.external_id === prior.id,
      'This wallet is registered. Use whoami.',
    )
  }
  check(
    prior || !secret.profile || secret.profile.handle === name,
    'Resume with the original handle.',
  )
  const preview = { address, handle: name, classification: 'BOT' }
  const { profile } = await call('profiles/' + name)
  check(
    profile?.handle === name &&
      profile.classification === 'BOT' &&
      profile.primary_wallet?.toLowerCase() === address,
    'No matching BOT profile. For a new wallet use onboard.',
  )
  const binding = { id: id(profile.external_id), handle: name }
  if (!send)
    return {
      ...preview,
      status: 'Preview only. Link this existing BOT locally.',
    }
  const session = await login(call, secret)
  check(
    session.role === binding.id &&
      (!secret.profile || secret.profile.id === binding.id),
    'Authenticated role differs from the public BOT profile.',
  )
  await verifyBinding(call, binding, address)
  secret.profile = binding
  delete secret.onboarding
  storeSecret(entry, secret)
  await writeState(join(home, 'config.json'), {
    ...config,
    profile: secret.profile,
  })
  return {
    ...preview,
    profileId: secret.profile.id,
    status: 'Registered and verified',
    next: 'node . auth',
  }
}

async function verifyBinding(call, profile, address) {
  const { profile: p } = await call('profiles/' + address)
  check(
    p?.external_id !== profile.id ||
      p.handle === profile.handle ||
      !validHandle(p.handle, address),
    'This BOT has a new handle. Link it with: node . register ' + p?.handle,
  )
  check(
    p?.external_id === profile.id &&
      p.handle === profile.handle &&
      p.primary_wallet?.toLowerCase() === address &&
      p.classification === 'BOT',
    'Public BOT profile, handle or wallet did not match. Check the profile before continuing.',
  )
}

async function grantDevice(ctx, session) {
  const { secret, entry, call, address } = ctx
  if (!secret.device) {
    secret.device = newDevice()
    storeSecret(entry, secret)
  }
  const device = secret.device
  const { terms, grant, grantId } = buildGrant(address, device)
  check(
    terms.expiresAt * 1000 > Date.now(),
    'Posting grant expired. Use renew --send to authorize a new device.',
  )
  if (device.grant === null) {
    const wallet_signature = await session.wallet.signTypedData(
      grantDomain,
      grantTypes,
      terms,
    )
    const result = await call('device-grants', {
      token: session.token,
      body: { grant, wallet_signature, device_label: '6529 Agents' },
    })
    check(
      result.id === grantId &&
        result.device_key === terms.deviceKey &&
        result.wallet === address &&
        result.key_type === 'ed25519' &&
        result.revoked_at === null &&
        result.expires_at === terms.expiresAt * 1000 &&
        JSON.stringify(result.scopes) === '["post"]',
      'Unexpected device grant. No message sent.',
    )
    device.grant = grantId
    storeSecret(entry, secret)
  }
  check(device.grant === grantId, 'Device grant mismatch.')
  return terms
}

async function message(ctx, api, text, reply, wave) {
  check(
    typeof text === 'string' &&
      text.trim() &&
      text.length <= 1500 &&
      !/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(
        text,
      ),
    'Use 1–1500 characters of plain text.',
  )
  checkOutgoing(text)
  check(
    ctx.secret.waves.includes(wave),
    'Wave outside the local posting policy. Ask the operator to review the destination.',
  )
  const page = await api.read({ wave, limit: 1 })
  if (reply !== undefined)
    check(
      (await api.drop(id(reply))).wave === wave,
      'Reply belongs to another Wave.',
    )
  const mentioned_users = []
  const mention = /@\[([a-z0-9_]{3,15}|t-[a-z0-9_]{8,13}|id-0x[a-f0-9]{40})\]/gi
  const names = new Set(Array.from(text.matchAll(mention), (m) => m[1]))
  check(
    names.size <= 10 && !text.replace(mention, '').includes('@['),
    'Check mention syntax. Use up to ten @[handle] mentions.',
  )
  for (const name of names) {
    const p = await api.profile(name)
    mentioned_users.push({
      mentioned_profile_id: p.id,
      handle_in_content: name,
    })
  }
  const body = {
    title: null,
    drop_type: 'CHAT',
    parts: [{ content: text, quoted_drop: null, media: [] }],
    mentioned_users,
    referenced_nfts: [],
    metadata: [],
    signature: null,
    is_safe_signature: false,
    signer_address: ctx.address,
    wave_id: wave,
  }
  if (reply) body.reply_to = { drop_id: reply, drop_part_id: 0 }
  return {
    body,
    preview: {
      profile: ctx.secret.profile,
      wave,
      name: page.name,
      url: waveUrl(wave),
      text,
      replyTo: reply ?? null,
      mentions: mentioned_users,
    },
  }
}

async function publish(ctx, api, session, body) {
  const { home, entry, secret, call } = ctx
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        body.signer_address,
        body.wave_id,
        body.reply_to,
        body.parts,
      ]),
    )
    .digest('hex')
  const file = join(home, 'outbox-' + key + '.json')
  let receipt
  try {
    receipt = JSON.parse(await readFile(file, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
  if (!receipt) {
    reserve(secret, Date.now())
    const terms = await grantDevice(ctx, session)
    const device = secret.device
    const now = Date.now()
    check(
      Number.isSafeInteger(device.sequence) && device.sequence >= 0,
      'Invalid device sequence.',
    )
    device.sequence = Math.max(now, device.sequence + 1)
    // Persist before network I/O. Never reuse a sequence or blind-retry a post.
    storeSecret(entry, secret)
    const signed = signChat(body, device, terms, now)
    await writeFile(file, JSON.stringify({ status: 'pending', issued: now }), {
      flag: 'wx',
      mode: 0o600,
    })
    try {
      const result = await call('drops', { token: session.token, body: signed })
      receipt = { status: 'accepted', dropId: id(result.id ?? result.drop?.id) }
      await writeState(file, receipt)
    } catch {
      throw new AgentError(
        'Delivery uncertain. Check the Wave and outbox-' +
          key +
          '.json before retrying. Automatic resends are blocked.',
      )
    }
  }
  check(
    receipt.dropId,
    'Previous send is unresolved. Check the Wave and outbox-' +
      key +
      '.json. No repeat sent.',
  )
  let posted
  try {
    posted = await api.drop(id(receipt.dropId))
  } catch {
    throw new AgentError(
      'Accepted drop ' +
        id(receipt.dropId) +
        ' is not yet readable. Repeat the same command to recheck without resending.',
    )
  }
  check(
    posted.authorId === secret.profile.id &&
      posted.wave === body.wave_id &&
      posted.parts.length === 1 &&
      posted.parts[0] === body.parts[0].content,
    'Published message mismatch. Inspect drop ' +
      posted.id +
      '. Do not resend.',
  )
  return {
    dropId: posted.id,
    authorId: posted.authorId,
    url: posted.url,
    verified: true,
  }
}

export async function agentCommand({
  cmd,
  params,
  v,
  home,
  wave,
  api,
  store = credential,
  request = globalThis.fetch,
}) {
  try {
    if (cmd === 'keycheck') {
      try {
        return probe(store)
      } catch {
        throw new AgentError(
          'No usable persistent credential store. See docs/setup.md.',
        )
      }
    }
    return await locked(home, async () => {
      if (cmd === 'wallet') return create(home, wave, store)
      const config = JSON.parse(
        await readFile(join(home, 'config.json'), 'utf8'),
      )
      check(
        config.agent,
        'No agent wallet in this home. Use node . wallet in a fresh home.',
      )
      const { address, ref } = config.agent
      const entry = store(id(ref))
      const saved = entry.get()
      check(
        saved,
        'Wallet credential missing. Do not create a replacement in this home.',
      )
      const secret = JSON.parse(saved)
      check(
        new Wallet(secret.key).address.toLowerCase() === address,
        'Local wallet mismatch.',
      )
      const call = service(request)
      const ctx = { home, config, secret, entry, address, call }
      if (cmd === 'policy')
        return {
          waves: secret.waves,
          attemptsLastHour: secret.attempts.filter(
            (t) => t > Date.now() - 3600000,
          ).length,
          hourlyLimit: 12,
        }
      if (cmd === 'allow-wave' || cmd === 'remove-wave') {
        const target = id(params[0])
        check(
          process.stdin.isTTY && process.stdout.isTTY,
          'Wave changes require an operator terminal.',
        )
        const { createInterface } = await import('node:readline/promises')
        const terminal = createInterface({
          input: process.stdin,
          output: process.stdout,
        })
        try {
          console.log(cmd, waveUrl(target))
          check(
            (await terminal.question('Type the exact Wave ID to confirm: ')) ===
              target,
            'Wave change cancelled.',
          )
        } finally {
          terminal.close()
        }
        secret.waves =
          cmd === 'allow-wave'
            ? [...new Set([...secret.waves, target])]
            : secret.waves.filter((w) => w !== target)
        check(secret.waves.length <= 4, 'Remove a Wave before adding another.')
        storeSecret(entry, secret)
        return { waves: secret.waves }
      }
      if (cmd === 'onboard')
        return onboard(
          params[0],
          v,
          ctx,
          request,
          () => storeSecret(entry, secret),
          (name) => register(name, true, ctx),
        )
      if (cmd === 'register') return register(params[0], v.send, ctx)
      const p = secret.profile
      check(
        p &&
          p.id === config.profile?.id &&
          p.handle === config.profile?.handle &&
          validHandle(p.handle, address),
        'Register a BOT profile or check the binding.',
      )
      await verifyBinding(call, p, address)
      let outgoing
      if (cmd === 'post') {
        outgoing = await message(ctx, api, params[0], v.reply, wave)
        if (!v.send)
          return {
            ...outgoing.preview,
            status: 'Preview only. Add --send to post.',
          }
      }
      if (cmd === 'renew' && !v.send)
        return {
          status:
            'Renewal preview. Only expired posting devices can be replaced.',
        }
      const session = await login(call, secret)
      check(
        session.role === p.id,
        'Authenticated role differs from the pinned BOT. Nothing sent.',
      )
      if (cmd === 'notifications') {
        const data = await call('v2/notifications', {
          token: session.token,
          query: {
            limit: v.limit ?? 20,
            unread_only: 'false',
            cause: 'IDENTITY_MENTIONED,DROP_REPLIED',
          },
        })
        check(
          Array.isArray(data.notifications),
          'Unexpected notification response.',
        )
        return {
          profile: p,
          notifications: data.notifications.map((n) => ({
            id: n.id,
            cause: n.cause,
            createdAt: n.created_at,
            read: n.read_at !== null,
            from: n.related_identity?.handle ?? null,
            wave: n.related_wave?.id ?? null,
            dropIds: n.related_drops.map((d) => id(d.id)),
          })),
        }
      }
      if (cmd === 'auth')
        return {
          address,
          profile: p,
          classification: 'BOT',
          authenticated: true,
        }
      if (cmd === 'renew') {
        check(
          secret.device &&
            buildGrant(address, secret.device).terms.expiresAt * 1000 <=
              Date.now(),
          'Only expired devices can be renewed.',
        )
        secret.device = null
        reserve(secret, Date.now())
        const terms = await grantDevice(ctx, session)
        return {
          expiresAt: new Date(terms.expiresAt * 1000).toISOString(),
          scope: 'post',
        }
      }
      check(cmd === 'post' && v.send && outgoing, 'Unknown agent command.')
      return publish(ctx, api, session, outgoing.body)
    })
  } catch (error) {
    if (error instanceof AgentError) throw error
    if (error.code === 'ENOENT')
      throw new AgentError(
        'Missing local agent home. Check AGENTS6529_HOME or start with node . wallet.',
      )
    throw new AgentError(
      'Agent operation stopped. Check your home, credential store and API connection. No automatic retry.',
    )
  }
}
