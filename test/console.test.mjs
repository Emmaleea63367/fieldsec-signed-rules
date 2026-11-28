import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'
import { buildModel } from '../src/model.mjs'
import { runDrill } from '../src/planner.mjs'
import { runCommand } from '../src/console.mjs'
import { main } from '../tools/console.mjs'

async function snapshot() {
  return runDrill(buildModel(await readFeed()))
}

test('summary 汇总端点覆盖、在途安排与对象处置', async () => {
  const out = runCommand(await snapshot(), 'summary', [])
  assert.match(out, /终端 a：/)
  assert.match(out, /有效包：full（回执 @22）/)
  assert.match(out, /终端 b：/)
  assert.match(out, /有效包：rescue（回执 @10）/)
  assert.match(out, /a\/file-a：可继续使用/)
  assert.match(out, /a\/file-b：需隔离/)
  assert.match(out, /b\/file-c：复核处置/)
})

test('coverage 列出可作答与无法可靠作答的检查及回执取舍', async () => {
  const out = runCommand(await snapshot(), 'coverage', ['a'])
  assert.match(out, /可作答检查：basic, macro/)
  assert.match(out, /无法可靠作答：无/)
  assert.match(out, /@8 legacy ok — 拒绝/)
  assert.match(out, /@24 plus ok — 拒绝/)
  assert.match(out, /@22 full ok — 接受/)
})

test('tasks 默认只在途与未确认，--all 含历史', async () => {
  const snap = await snapshot()
  const open = runCommand(snap, 'tasks', [])
  assert.match(open, /补扫 b\/file-c/)
  assert.doesNotMatch(open, /换装 b→rescue/)
  const all = runCommand(snap, 'tasks', ['--all'])
  assert.match(all, /换装 b→rescue（已确认/)
})

test('object 给出对象当前依据的每条有效证据', async () => {
  const out = runCommand(await snapshot(), 'object', ['file-a'])
  assert.match(out, /对象 a\/file-a @\d+：可继续使用/)
  assert.match(out, /@13 rescue\/macro unknown — 没有可信完成信号/)
  assert.match(out, /@23 full\/macro clear — 有效放行证据/)
})

test('CLI 入口支持 --json 与未知命令报错', async () => {
  let out = '', err = ''
  const io = { stdout: s => { out += s }, stderr: s => { err += s } }
  const code = await main(['--json'], io)
  assert.equal(code, 0)
  const snap = JSON.parse(out)
  assert.equal(snap.minute, 24)
  assert.equal(typeof snap.endpoints[0].id, 'string')
  await assert.rejects(main(['bogus'], io), /未知命令/)
})
