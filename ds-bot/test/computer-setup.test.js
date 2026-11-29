import assert from 'node:assert/strict'
import { test } from 'node:test'
import { desktopProgressPercent, runPrivateDesktopSetup } from '../src/client/computer-setup.js'

function wizard(stage) {
  const calls = []
  const controller = new AbortController()
  const tasks = Object.fromEntries(Object.entries({ install: 'start', start: 'prepare', prepare: 'prepared', rebuild: 'prepared', prepared: 'ready' })
    .map(([step, next]) => [step, async () => {
      calls.push(step)
      stage = next
      return true
    }]))
  return { calls, controller, tasks, run: () => runPrivateDesktopSetup({ signal: controller.signal, readStage: async () => stage, tasks }) }
}

test('private desktop setup advances through each missing step', async () => {
  for (const [initial, expected] of [
    ['install', ['install', 'start', 'prepare', 'prepared']],
    ['start', ['start', 'prepare', 'prepared']],
    ['prepare', ['prepare', 'prepared']],
    ['rebuild', ['rebuild', 'prepared']],
    ['prepared', ['prepared']],
  ]) {
    const { run, calls } = wizard(initial)
    await run()
    assert.deepEqual(calls, expected)
  }
})

test('a failed step stops setup and a retry starts from the detected step', async () => {
  const { run, tasks, calls } = wizard('start')
  const prepare = tasks.prepare
  tasks.prepare = async () => { throw new Error('Image import failed') }
  await assert.rejects(run(), /Image import failed/u)
  assert.deepEqual(calls, ['start'])
  tasks.prepare = prepare
  await run()
  assert.deepEqual(calls, ['start', 'prepare', 'prepared'])
})

test('setup stops if a step stays incomplete, requires action, or the dialog closes', async () => {
  const unchanged = wizard('start')
  unchanged.tasks.start = async () => true
  await assert.rejects(unchanged.run(), /did not finish this step/u)
  assert.deepEqual(unchanged.calls, [])

  const needsUser = wizard('rebuild')
  needsUser.tasks.rebuild = async () => false
  await needsUser.run()
  assert.deepEqual(needsUser.calls, [])

  const cancelled = wizard('prepare')
  const prepare = cancelled.tasks.prepare
  cancelled.tasks.prepare = async () => {
    await prepare()
    cancelled.controller.abort()
    return true
  }
  await assert.rejects(cancelled.run(), { name: 'AbortError' })
  assert.deepEqual(cancelled.calls, ['prepare'])
})

test('desktop progress uses phase and measured work without going backwards', () => {
  const halfImport = desktopProgressPercent('prepare', 'importing-image', { step: 50, total: 100 })
  assert.equal(halfImport, 67)
  assert.equal(desktopProgressPercent('prepare', 'checking-image-archive', { step: 50, total: 100 }, halfImport), halfImport)
  assert.equal(desktopProgressPercent('rebuild', 'importing-image', { step: 101, total: 100 }), 95)
  assert.equal(desktopProgressPercent('create', 'waiting-desktop'), 70)
  assert.equal(desktopProgressPercent('create', 'capturing-frame'), 95)
  assert.equal(desktopProgressPercent('start', 'waiting-runtime', { step: 1, total: 0 }), 75)
})
