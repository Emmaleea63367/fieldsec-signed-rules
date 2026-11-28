import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildModel } from '../src/model.mjs'
import { runDrill } from '../src/planner.mjs'
import { readFeed } from '../tools/read-feed.mjs'

async function fixtureSnap() {
  return runDrill(buildModel(await readFeed()))
}

test('替换安排：b 换装 rescue 被回执确认，a 先 core 后被 full 取代', async () => {
  const snap = await fixtureSnap()
  const replaces = snap.tasks.filter(t => t.kind === 'replace')
  const bRescue = replaces.find(t => t.endpoint === 'b')
  assert.equal(bRescue.package, 'rescue')
  assert.equal(bRescue.state, 'confirmed')
  const aCore = replaces.find(t => t.endpoint === 'a' && t.package === 'core')
  assert.equal(aCore.state, 'superseded')
  const aFull = replaces.find(t => t.endpoint === 'a' && t.package === 'full')
  assert.equal(aFull.state, 'confirmed')
})

test('补扫安排不重复、不遗漏真正失去覆盖的终端', async () => {
  const snap = await fixtureSnap()
  // 同一终端同一对象只有一条补扫安排
  const keys = snap.tasks.filter(t => t.kind === 'rescan').map(t => `${t.endpoint}/${t.object}`)
  assert.equal(new Set(keys).size, keys.length)
  // 结尾仍在途：a 的 file-b 与 b 的 file-c 都在，b 不被遗漏
  const open = snap.openTasks.filter(t => t.kind === 'rescan').map(t => `${t.endpoint}/${t.object}`).sort()
  assert.deepEqual(open, ['a/file-b', 'b/file-c'])
  // file-a 的补扫由 @23 有效 clear 确认，而非 @13 的 unknown
  const fileA = snap.tasks.find(t => t.kind === 'rescan' && t.object === 'file-a')
  assert.equal(fileA.state, 'confirmed')
  assert.equal(fileA.history.at(-1).minute, 23)
})

test('规划幂等：重复回放得到相同安排', async () => {
  const a = await fixtureSnap()
  const b = await fixtureSnap()
  assert.deepEqual(
    a.tasks.map(t => [t.id, t.kind, t.endpoint, t.object ?? t.package, t.state]),
    b.tasks.map(t => [t.id, t.kind, t.endpoint, t.object ?? t.package, t.state]),
  )
})

test('补扫槽位限制：超出的对象排队，确认后递补', () => {
  const model = buildModel({
    rulesets: [['p', null, 'v1', 'root-a', ['basic']]],
    compat: { a: ['v1'] },
    packagesOnHand: { a: ['p'] },
    trust: ['root-a'],
    signals: [
      ['a', 'obj-1', 'p', 'basic', 'unknown'],
      ['a', 'obj-2', 'p', 'basic', 'unknown'],
    ],
    initialInstall: [['a', 'p', 0]],
    recheckSlots: { a: 1 },
    events: [[5, 'check', 'a', 'obj-1', 'p', 'basic', 'clear']],
  })
  const mid = runDrill(model, { at: 4 })
  const pending = mid.tasks.filter(t => t.kind === 'rescan')
  assert.equal(pending.filter(t => t.state === 'open').length, 1)
  assert.equal(pending.filter(t => t.state === 'queued').length, 1)
  const end = runDrill(model)
  const obj2 = end.tasks.find(t => t.object === 'obj-2')
  assert.equal(obj2.state, 'open') // obj-1 确认后 obj-2 递补在途
})

test('无完整安全替代时登记等待中的替换安排', () => {
  const model = buildModel({
    rulesets: [['old', null, 'v1', 'vendor-x', ['basic']]],
    compat: { a: ['v1'] },
    packagesOnHand: { a: ['old'] },
    trust: ['vendor-x'],
    signals: [['a', 'obj-1', 'old', 'basic', 'unknown']],
    initialInstall: [['a', 'old', 0]],
    events: [[3, 'untrust', 'vendor-x']],
  })
  const snap = runDrill(model)
  const repl = snap.tasks.find(t => t.kind === 'replace')
  assert.equal(repl.state, 'blocked')
  assert.equal(repl.package, null)
  assert.equal(snap.endpoints[0].restricted, true)
})

test('换装候选包被撤信时取消原安排', () => {
  const model = buildModel({
    rulesets: [
      ['old', null, 'v1', 'vendor-x', ['basic']],
      ['cand', null, 'v1', 'root-a', ['basic']],
    ],
    compat: { a: ['v1'] },
    packagesOnHand: { a: ['old', 'cand'] },
    trust: ['vendor-x', 'root-a'],
    signals: [['a', 'obj-1', 'old', 'basic', 'unknown']],
    initialInstall: [['a', 'old', 0]],
    events: [[3, 'untrust', 'vendor-x'], [6, 'untrust', 'root-a']],
  })
  const snap = runDrill(model)
  const repl = snap.tasks.find(t => t.kind === 'replace' && t.package === 'cand')
  assert.equal(repl.state, 'cancelled')
})
