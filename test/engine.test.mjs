import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildModel } from '../src/model.mjs'
import {
  coverage, effectiveInstall, evaluateObjects, evidenceStatus,
  isSignerTrusted, packageUsable,
} from '../src/engine.mjs'
import { runDrill } from '../src/planner.mjs'
import { readFeed } from '../tools/read-feed.mjs'

async function fixtureModel() {
  return buildModel(await readFeed())
}

test('增量包需以准确基包及可用签发关系评估整包', async () => {
  const model = await fixtureModel()
  // plus 是 core 的增量：基包在手、两级签发均可信、格式支持 → 可用
  assert.equal(packageUsable(model, 'plus', 'a', 0).usable, true)
  // 撤掉 vendor-x 后整包不可用（自身签发失效）
  assert.equal(packageUsable(model, 'plus', 'a', 6).usable, false)
  // 基包不在手 → 增量数据无法评估
  const noBase = buildModel({
    rulesets: [['core', null, 'v1', 'root-a', ['basic']], ['plus', 'core', 'v2', 'vendor-x', ['basic', 'macro']]],
    compat: { c: ['v1', 'v2'] },
    packagesOnHand: { c: ['plus'] },
    trust: ['root-a', 'vendor-x'],
  })
  assert.match(packageUsable(noBase, 'plus', 'c', 0).reason, /缺少准确基包 core/)
  // 基包签发被撤 → 整包不可用
  const baseRevoked = buildModel({
    rulesets: [['core', null, 'v1', 'root-a', ['basic']], ['plus', 'core', 'v2', 'vendor-x', ['basic', 'macro']]],
    compat: { c: ['v1', 'v2'] },
    packagesOnHand: { c: ['core', 'plus'] },
    trust: ['root-a', 'vendor-x'],
    events: [[3, 'untrust', 'root-a']],
  })
  assert.match(packageUsable(baseRevoked, 'plus', 'c', 5).reason, /基包 core 的签发关系不可用/)
})

test('撤信后同一签发方的老规则不能当安全回滚，重新出现的签收无效', async () => {
  const model = await fixtureModel()
  // legacy 与 plus 同属被撤签发方 vendor-x：回滚与再签收都不生效
  assert.equal(packageUsable(model, 'legacy', 'a', 8).usable, false)
  assert.equal(packageUsable(model, 'plus', 'a', 24).usable, false)
  // 有效安装：6 之后 plus 失效，legacy 回滚被拒，直到 full 的回执
  assert.equal(effectiveInstall(model, 'a', 5)?.package, 'plus')
  assert.equal(effectiveInstall(model, 'a', 10), null)
  assert.equal(effectiveInstall(model, 'a', 23)?.package, 'full')
  assert.equal(effectiveInstall(model, 'a', 24)?.package, 'full') // plus@24 签收不顶掉 full
  const snap = runDrill(model)
  const a = snap.endpoints.find(e => e.id === 'a')
  const rejected = a.receipts.filter(r => !r.accepted).map(r => r.package)
  assert.deepEqual(rejected, ['legacy', 'plus'])
})

test('终端组件格式不同：b 不支持 v2 的 full 包', async () => {
  const model = buildModel({
    rulesets: [['full', null, 'v2', 'root-b', ['basic', 'macro']]],
    compat: { b: ['v1'] },
    packagesOnHand: { b: ['full'] },
    trust: ['root-b'],
  })
  assert.match(packageUsable(model, 'full', 'b', 0).reason, /不支持包格式 v2/)
})

test('撤信支持范围与期限', () => {
  const model = buildModel({
    rulesets: [['p1', null, 'v1', 'vendor-x', ['basic']], ['p2', null, 'v1', 'vendor-x', ['basic']]],
    compat: { a: ['v1'] },
    packagesOnHand: { a: ['p1', 'p2'] },
    trust: ['vendor-x'],
    events: [[5, 'untrust', 'vendor-x', 'p1'], [7, 'untrust', 'vendor-x', null, 9]],
  })
  // 包级撤信只及 p1
  assert.equal(isSignerTrusted(model, 'vendor-x', 'p1', 6), false)
  assert.equal(isSignerTrusted(model, 'vendor-x', 'p2', 6), true)
  // 全签发方撤信带期限：9 之后恢复
  assert.equal(isSignerTrusted(model, 'vendor-x', 'p2', 8), false)
  assert.equal(isSignerTrusted(model, 'vendor-x', 'p2', 10), true)
})

test('只在新版覆盖的检测结果不因回滚变干净', async () => {
  // 撤信后、替代包到位前：file-a 的 macro 命中不能变干净，只能复核处置
  const model = await fixtureModel()
  const mid = runDrill(model, { at: 12 })
  assert.equal(mid.objects.find(o => o.id === 'file-a').disposition, 'review')
  // 回滚到可信但范围更小的包也一样：阳性证据保留复核，不放行
  const rollback = buildModel({
    rulesets: [
      ['big', null, 'v1', 'root-a', ['basic', 'macro']],
      ['small', null, 'v1', 'root-a', ['basic']],
    ],
    compat: { a: ['v1'] },
    packagesOnHand: { a: ['big', 'small'] },
    trust: ['root-a'],
    signals: [['a', 'obj-x', 'big', 'macro', 'hit']],
    initialInstall: [['a', 'big', 0]],
    events: [[5, 'install', 'a', 'small', 'ok']],
  })
  const snap = runDrill(rollback)
  const obj = snap.objects.find(o => o.id === 'obj-x')
  assert.equal(obj.disposition, 'review')
  assert.match(obj.summary, /检测范围缩小/)
})

test('误报撤销要区分仍有其他依据的对象', async () => {
  const model = await fixtureModel()
  const snap = runDrill(model)
  // file-b 的 basic 命中被误报撤销，但 macro 命中仍在 → 不放行
  const fileB = snap.objects.find(o => o.id === 'file-b')
  assert.equal(fileB.disposition, 'isolated')
  assert.match(fileB.summary, /plus\/macro@0/)
  assert.equal(fileB.evidence.find(e => e.rule === 'basic').status, 'revoked-fp')
  // 唯一依据被误报撤销 → 可继续使用
  const sole = buildModel({
    rulesets: [['p', null, 'v1', 'root-a', ['basic']]],
    compat: { a: ['v1'] },
    packagesOnHand: { a: ['p'] },
    trust: ['root-a'],
    signals: [['a', 'obj-y', 'p', 'basic', 'hit']],
    initialInstall: [['a', 'p', 0]],
    events: [[4, 'false-positive', 'p', 'basic']],
  })
  const obj = runDrill(sole).objects.find(o => o.id === 'obj-y')
  assert.equal(obj.disposition, 'usable')
  assert.match(obj.summary, /误报/)
})

test('旧签收与未知结果不作撤信后的放行证据，有效新扫描才能放行', async () => {
  const model = await fixtureModel()
  const snap = runDrill(model)
  // file-c 的 clear 来自已撤信的 legacy → 复核处置
  const fileC = snap.objects.find(o => o.id === 'file-c')
  assert.equal(fileC.disposition, 'review')
  assert.match(fileC.summary, /不作放行证据/)
  // file-a 的 unknown@13 不放行；full/macro 的有效 clear@23 才放行
  const fileA = snap.objects.find(o => o.id === 'file-a')
  assert.equal(fileA.disposition, 'usable')
  assert.match(fileA.summary, /full\/macro@23/)
  assert.equal(fileA.evidence.find(e => e.minute === 13).status, 'unknown')
})

test('受限模式明确哪些检查不能可靠作答', async () => {
  const model = await fixtureModel()
  const mid = runDrill(model, { at: 12 })
  const a = mid.endpoints.find(e => e.id === 'a')
  assert.equal(a.restricted, true)
  assert.deepEqual(a.unanswerable.sort(), ['basic', 'macro'])
  const end = runDrill(model)
  assert.equal(end.endpoints.find(e => e.id === 'a').restricted, false)
  assert.equal(end.endpoints.find(e => e.id === 'b').restricted, false)
})
