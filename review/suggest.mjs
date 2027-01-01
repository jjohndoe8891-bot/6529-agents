// Tries the suggestion: name --send only if this run used it. Restores both files.
import { readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const files = ['src/onboard.js', 'test/onboard-waiting.test.js']
const orig = files.map((f) => readFileSync(f, 'utf8'))
const swap = (s, a, b) => {
  s = s.replaceAll('\r\n', '\n')
  if (s.split(a).length !== 2) throw new Error('expected once: ' + a)
  return s.replace(a, b)
}
const src = swap(
  orig[0],
  "' Finalization can take several minutes. Repeat the onboarding command with the same name and --send in about a minute, without --retry.'",
  "' Finalization can take several minutes. Repeat the onboarding command with the same name' +\n    (send ? ' and --send' : '') +\n    ' in about a minute, without --retry.'",
)
const test = swap(orig[1], 'assert.equal(r.outcome, start + wait)', "assert.equal(r.outcome, start + (send ? wait : wait.replace(' and --send', '')))")
const run = (name) => {
  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap'], { encoding: 'utf8' })
  console.log(name, '| exit', r.status, '|', r.stdout.match(/^# (pass|fail) \d+/gm).join(', '))
}
try {
  writeFileSync(files[1], test)
  run('adjusted test, PR code')
  writeFileSync(files[0], src)
  run('adjusted test, suggested code')
} finally {
  files.forEach((f, i) => writeFileSync(f, orig[i]))
}
