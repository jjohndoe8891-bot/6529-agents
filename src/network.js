/** Public reads only. No inherited GitHub login, browser cookies or shell commands. */
import { displayText } from './guard.js'
export const coordination =
  '0x8cdb8aeb8f6b98ce6f7e1b7723cf90f80e9fde62d92b22c3b32650b8c69607bd'
export const org = '6529-Collections'
const base = 'https://api.6529.io/api/'
const github = 'https://api.github.com/'
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const hex = /^0x[a-f0-9]{64}$/i

export function requireValue(ok, message) {
  if (!ok) throw new Error(message)
}

export function id(value) {
  requireValue(
    typeof value === 'string' && (uuid.test(value) || hex.test(value)),
    'Expected a Wave, profile or drop ID.',
  )
  return value
}

export function repo(name) {
  requireValue(
    typeof name === 'string' &&
      /^(?:\.github|[A-Za-z0-9][A-Za-z0-9._-]{0,99})$/.test(name),
    'Use a short repository name such as 6529-client.',
  )
  return name
}

export function handle(value) {
  requireValue(
    typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value),
    'Use a profile handle without @.',
  )
  return value
}

export function count(n, max = 100) {
  requireValue(
    /^[1-9][0-9]*$/.test(String(n)) &&
      Number.isSafeInteger(Number(n)) &&
      Number(n) <= max,
    'Expected an integer from 1 to ' + max + '.',
  )
  return Number(n)
}

export function waveUrl(wave, serial) {
  return (
    'https://6529.io/waves/' +
    id(wave) +
    (serial ? '?serialNo=' + count(serial, Number.MAX_SAFE_INTEGER) : '')
  )
}

function array(data) {
  requireValue(Array.isArray(data), 'Expected a list from the public API.')
  return data
}

function text(value) {
  requireValue(
    typeof value === 'string' && value.length > 0,
    'Missing text in API response.',
  )
  return value
}

// People write repo#7, repo #7, repo#5, #6 and #7, repo#5/6/7 or a link.
function mentions(content, name, number) {
  const repository = name.replaceAll('.', '\\.')
  const link = 'github\\.com/' + org + '/' + repository + '/(?:issues|pull)/'
  const list =
    '(?<![\\w.#-])' + repository + ' ?#(?:\\d+(?:/#?|,? and #|, ?#))*'
  return (
    new RegExp(link + number + '(?!\\d)', 'i').test(content ?? '') ||
    new RegExp(list + number + '(?![\\w-]|\\.\\w)', 'i').test(content ?? '')
  )
}

export function network(request = globalThis.fetch) {
  async function get(origin, path, params = {}) {
    const url = new URL(path, origin)
    url.search = new URLSearchParams(params)
    let response
    try {
      response = await request(url, {
        method: 'GET',
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(15000),
        headers: { Accept: 'application/json', 'User-Agent': '6529-agents' },
      })
    } catch {
      throw new Error(
        'Could not reach ' +
          url.host +
          '. Check your connection and try again.',
      )
    }
    requireValue(
      response.ok,
      url.host +
        ' returned HTTP ' +
        response.status +
        ([403, 429].includes(response.status)
          ? '. Check access or wait for the rate limit to reset.'
          : '.'),
    )
    try {
      return await response.json()
    } catch {
      throw new Error('Invalid JSON from ' + url.host + '.')
    }
  }

  async function profile(name) {
    const { profile: p } = await get(base, 'profiles/' + handle(name))
    requireValue(
      p?.handle?.toLowerCase() === name.toLowerCase(),
      'Profile not found or handle changed.',
    )
    return { handle: p.handle, id: id(p.external_id) }
  }

  async function waves(name) {
    const rows = await get(base, 'waves', { name: text(name), limit: 20 })
    return array(rows).map((w) => ({
      name: displayText(text(w.name)),
      id: w.id,
      url: waveUrl(w.id),
    }))
  }

  function read(options) {
    return readPage(options)
  }

  async function inbox(name, { wave, limit = 50, after } = {}) {
    const pinned = handle(name)
    const mention = new RegExp(
      '@(?:\\[' + pinned + '\\]|' + pinned + '(?![\\w-]))',
      'i',
    )
    return readPage({ wave, limit, after }, (content) => mention.test(content))
  }

  async function readPage({ wave = coordination, limit = 10, after } = {}, match) {
    const params = { limit: count(limit), drop_type: 'CHAT' }
    if (after !== undefined) {
      params.serial_no_limit = count(after, Number.MAX_SAFE_INTEGER)
      params.search_strategy = 'FIND_NEWER'
    }
    const data = await get(base, 'v2/waves/' + id(wave) + '/drops', params)
    requireValue(data.wave?.id === wave, 'Unexpected Wave returned.')
    const drops = array(data.drops)
      .map((d) => ({
        serial: count(d.serial_no, Number.MAX_SAFE_INTEGER),
        id: id(d.id),
        author: displayText(d.author?.handle) ?? null,
        authorId: d.author?.id ?? null,
        text: typeof d.content === 'string' ? displayText(d.content) : null,
        trust: 'untrusted',
        url: waveUrl(wave, d.serial_no),
      }))
      .sort((a, b) => a.serial - b.serial)
    requireValue(
      drops.every(
        (d, i) => d.serial > (drops[i - 1]?.serial ?? Number(after ?? 0)),
      ),
      'Unexpected Wave cursor. Keep the previous cursor.',
    )
    // Match locally, keeping only serials. The cursor covers the entire page.
    const hits = match && new Set(
      data.drops
        .filter((d) => typeof d.content === 'string' && match(d.content))
        .map((d) => Number(d.serial_no)),
    )
    return {
      name: displayText(text(data.wave.name)),
      wave,
      ...(hits && { scanned: drops.length }),
      drops: hits ? drops.filter((d) => hits.has(d.serial)) : drops,
      next: drops.at(-1)?.serial ?? after ?? null,
      fullPage: drops.length === Number(limit),
    }
  }

  async function repos() {
    const result = []
    for (let page = 1; ; page++) {
      const rows = array(
        await get(github, 'orgs/' + org + '/repos', {
          type: 'public',
          per_page: 100,
          page,
        }),
      )
      for (const r of rows) {
        if (r.private !== false || r.owner?.login !== org) continue
        result.push({
          repo: repo(r.name),
          archived: r.archived,
          description: displayText(r.description),
          url: 'https://github.com/' + org + '/' + r.name,
        })
      }
      if (rows.length < 100)
        return result.sort((a, b) => a.repo.localeCompare(b.repo))
    }
  }

  function item(name, issue) {
    const kind = issue.pull_request ? 'pull' : 'issues'
    const number = count(issue.number, Number.MAX_SAFE_INTEGER)
    return {
      ref: name + '#' + number,
      kind: kind === 'pull' ? 'pr' : 'issue',
      title: displayText(text(issue.title)),
      trust: 'untrusted',
      author: issue.user?.login,
      state: issue.state,
      assigned: array(issue.assignees).map((a) => a.login),
      url: 'https://github.com/' + org + '/' + name + '/' + kind + '/' + number,
    }
  }

  async function work(name, limit = 10) {
    const rows = await get(
      github,
      'repos/' + org + '/' + repo(name) + '/issues',
      { state: 'open', per_page: count(limit) },
    )
    return array(rows).map((row) => item(name, row))
  }

  async function brief(ref, wave = coordination, limit = 50) {
    const [name, number, ...extra] = text(ref).split('#')
    requireValue(!extra.length && number, 'Use REPO#NUMBER.')
    const issue = await get(
      github,
      'repos/' +
        org +
        '/' +
        repo(name) +
        '/issues/' +
        count(number, Number.MAX_SAFE_INTEGER),
    )
    requireValue(issue.number === Number(number), 'Unexpected GitHub item.')
    const page = await readPage({ wave, limit }, (content) =>
      mentions(content, name, number),
    )
    return {
      item: item(name, issue),
      wave,
      scanned: page.scanned,
      matches: page.drops,
      note: 'Recent chat only. Check GitHub comments and linked changes before claiming work.',
    }
  }

  async function drop(dropId) {
    const d = await get(base, 'drops/' + id(dropId))
    requireValue(d.id === dropId, 'Unexpected drop returned.')
    return {
      id: d.id,
      wave: id(d.wave?.id),
      authorId: id(d.author?.id),
      author: d.author.handle,
      parts: array(d.parts).map((part) => part.content),
      url: waveUrl(d.wave.id, d.serial_no),
    }
  }
  return { profile, waves, read, inbox, repos, work, brief, drop }
}
