// 调度：按事件流安排规则替换与重新检查，确认在途安排，输出负责人快照。
import {
  coverage, effectiveInstall, evaluateObjects, evidenceStatus,
  isSignerTrusted, neededChecks, packagesOnHand, packageUsable,
} from './engine.mjs'

const OPEN_STATES = new Set(['open', 'queued', 'blocked'])
export const isOpenTask = t => OPEN_STATES.has(t.state)

class Ledger {
  constructor() { this.tasks = []; this.seq = 0 }
  byKey(kind, endpoint, objectOrPkg) { return this.tasks.find(t => t.kind === kind && t.endpoint === endpoint && (t.object ?? t.package) === objectOrPkg) }
  openReplace(endpoint) { return this.tasks.find(t => t.kind === 'replace' && t.endpoint === endpoint && isOpenTask(t)) }
  add(kind, endpoint, fields, state, minute, reason, decisions) {
    const task = {
      id: `T${++this.seq}`, kind, endpoint,
      package: fields.package ?? null, object: fields.object ?? null,
      state, createdAt: minute, history: [{ minute, state, reason }],
    }
    this.tasks.push(task)
    decisions.push({ minute, kind: 'task', message: `新建安排 ${task.id}（${describeTask(task)}）：${reason}` })
    return task
  }
  transition(task, state, minute, reason, decisions) {
    if (task.state === state) return
    task.state = state
    task.history.push({ minute, state, reason })
    decisions.push({ minute, kind: 'task', message: `安排 ${task.id}（${describeTask(task)}）→ ${stateName(state)}：${reason}` })
  }
}

function describeTask(t) {
  return t.kind === 'replace'
    ? `换装 ${t.endpoint} → ${t.package ?? '待安全替代包'}`
    : `补扫 ${t.endpoint}/${t.object}`
}

export function stateName(s) {
  return { open: '在途', queued: '排队等槽位', blocked: '等待覆盖', confirmed: '已确认', superseded: '已被取代', cancelled: '已取消' }[s] ?? s
}

/** 为终端挑选安全替代包：签发可用、格式兼容、基包链完整，尽量覆盖仍需作答的检查。 */
export function chooseReplacement(model, endpoint, minute, cov) {
  const needed = cov.needed
  const scoreOf = pkgId => {
    const rules = model.rulesets.get(pkgId).rules
    return needed.filter(r => rules.includes(r)).length
  }
  const currentScore = cov.effective ? scoreOf(cov.effective.package) : -1
  let best = null
  for (const pkgId of [...packagesOnHand(model, endpoint, minute)].sort()) {
    if (!packageUsable(model, pkgId, endpoint, minute).usable) continue
    const score = scoreOf(pkgId)
    if (!best || score > best.score || (score === best.score && model.rulesets.get(pkgId).rules.length > best.size)) {
      best = { pkgId, score, size: model.rulesets.get(pkgId).rules.length }
    }
  }
  if (!best || best.score <= currentScore) return null
  return best.pkgId
}

/** 一次规划过：为每个终端安排替换与补扫。重复执行不产生重复安排。 */
function planPass(model, ledger, minute, decisions) {
  for (const endpoint of model.endpoints) {
    const cov = coverage(model, endpoint, minute)

    // —— 规则替换 ——
    const openRepl = ledger.openReplace(endpoint)
    if (openRepl?.package && !packageUsable(model, openRepl.package, endpoint, minute).usable) {
      ledger.transition(openRepl, 'cancelled', minute, `包 ${openRepl.package} 的签发关系不再可用`, decisions)
    }
    const best = chooseReplacement(model, endpoint, minute, cov)
    const current = ledger.openReplace(endpoint)
    if (best) {
      if (!current) {
        ledger.add('replace', endpoint, { package: best }, 'open', minute, `当前覆盖不足，安排换装 ${best}`, decisions)
      } else if (current.package !== best) {
        ledger.transition(current, 'superseded', minute, `更优替代包 ${best} 可用`, decisions)
        ledger.add('replace', endpoint, { package: best }, 'open', minute, `改安排换装 ${best}`, decisions)
      }
    } else if (current && !cov.restricted) {
      ledger.transition(current, 'cancelled', minute, '覆盖已恢复，无需替换', decisions)
    } else if (!current && cov.restricted && !best) {
      ledger.add('replace', endpoint, {}, 'blocked', minute, '无完整安全替代，端点保持受限模式', decisions)
    }

    // —— 重新检查 ——
    for (const obj of evaluateObjects(model, endpoint, minute, cov)) {
      const key = obj.id
      let task = ledger.byKey('rescan', endpoint, key)
      if (obj.disposition === 'usable') {
        if (task && isOpenTask(task)) ledger.transition(task, 'cancelled', minute, '对象已可继续使用，无需补扫', decisions)
        continue
      }
      const canAnswer = cov.effective != null && obj.evidenceRules.every(r => cov.covered.includes(r))
      if (!task) {
        task = ledger.add('rescan', endpoint, { object: key }, canAnswer ? 'open' : 'blocked', minute,
          canAnswer ? '安排重新检查' : '等待能作答相关检查的有效包', decisions)
      } else if (isOpenTask(task)) {
        if (canAnswer && task.state === 'blocked') {
          ledger.transition(task, 'open', minute, `有效包 ${cov.effective.package} 已具备覆盖`, decisions)
        } else if (!canAnswer && task.state !== 'blocked') {
          ledger.transition(task, 'blocked', minute, '当前有效包无法作答相关检查', decisions)
        }
      }
    }

    // —— 补扫槽位：同一终端同一时间在途补扫不超过 recheckSlots ——
    const slots = model.recheckSlots.get(endpoint) ?? 1
    const pending = ledger.tasks
      .filter(t => t.kind === 'rescan' && t.endpoint === endpoint && (t.state === 'open' || t.state === 'queued'))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id, undefined, { numeric: true }))
    pending.forEach((task, i) => {
      const want = i < slots ? 'open' : 'queued'
      if (task.state !== want) {
        ledger.transition(task, want, minute, want === 'open' ? '补扫槽位可用' : `补扫槽位已满（${slots}）`, decisions)
      }
    })
  }
}

/** 事件回执确认：安装回执确认换装；有效检查结果确认补扫。 */
function applyEvent(model, ledger, ev, decisions) {
  const { minute } = ev
  if (ev.type === 'install') {
    if (ev.status !== 'ok') {
      decisions.push({ minute, kind: 'receipt', message: `回执 ${ev.endpoint}←${ev.package} 状态 ${ev.status}，不作为安装证据` })
      return
    }
    const usable = packageUsable(model, ev.package, ev.endpoint, minute)
    const task = ledger.openReplace(ev.endpoint)
    if (task && task.package === ev.package && usable.usable) {
      ledger.transition(task, 'confirmed', minute, '安装回执确认', decisions)
    } else if (!usable.usable) {
      decisions.push({ minute, kind: 'receipt', message: `拒绝回执 ${ev.endpoint}←${ev.package}：${usable.reason}；撤信后同一签发方的老规则不能当安全回滚` })
    } else {
      decisions.push({ minute, kind: 'receipt', message: `回执 ${ev.endpoint}←${ev.package} 非操作台安排，已记录并按实际覆盖评估` })
    }
  }
  if (ev.type === 'check') {
    const task = ledger.byKey('rescan', ev.endpoint, ev.object)
    if (ev.result === 'unknown') {
      decisions.push({ minute, kind: 'check', message: `${ev.endpoint}/${ev.object} 的 unknown 结果不作放行证据，补扫安排保持未确认` })
      return
    }
    const status = evidenceStatus(model, ev.endpoint, { ...ev, source: 'check' }, minute)
    if (task && isOpenTask(task) && (status === 'valid-clear' || status === 'standing-hit')) {
      ledger.transition(task, 'confirmed', minute, `检查结果 ${ev.result} 确认`, decisions)
    } else if (status !== 'valid-clear' && status !== 'standing-hit') {
      decisions.push({ minute, kind: 'check', message: `${ev.endpoint}/${ev.object} 的检查结果无效（${status}），不作为证据` })
    }
  }
}

/** 回放演练：处理事件流并持续规划，返回负责人快照。 */
export function runDrill(model, opts = {}) {
  const maxMinute = Math.max(0, ...model.events.map(e => e.minute))
  const at = Math.min(opts.at ?? maxMinute, maxMinute)
  const ledger = new Ledger()
  const decisions = []
  planPass(model, ledger, 0, decisions)
  const minutes = [...new Set(model.events.filter(e => e.minute <= at).map(e => e.minute))].sort((a, b) => a - b)
  for (const m of minutes) {
    for (const ev of model.events.filter(e => e.minute === m).sort((a, b) => a.seq - b.seq)) {
      applyEvent(model, ledger, ev, decisions)
    }
    planPass(model, ledger, m, decisions)
  }
  return buildSnapshot(model, ledger, at, decisions)
}

function buildSnapshot(model, ledger, minute, decisions) {
  const endpoints = model.endpoints.map(id => {
    const cov = coverage(model, id, minute)
    const objects = evaluateObjects(model, id, minute, cov)
    return {
      id,
      effectivePackage: cov.effective?.package ?? null,
      effectiveSince: cov.effective?.receipt.minute ?? null,
      restricted: cov.restricted,
      covered: cov.covered, needed: cov.needed,
      operable: cov.operable, unanswerable: cov.unanswerable,
      onHand: [...packagesOnHand(model, id, minute)].sort().map(pkgId => {
        const u = packageUsable(model, pkgId, id, minute)
        return { id: pkgId, usable: u.usable, reason: u.reason, installed: cov.effective?.package === pkgId }
      }),
      receipts: model.installs
        .filter(i => i.endpoint === id && i.minute <= minute)
        .sort((a, b) => a.minute - b.minute)
        .map(i => {
          const u = packageUsable(model, i.package, id, i.minute)
          return {
            minute: i.minute, package: i.package, status: i.status,
            accepted: i.status === 'ok' && u.usable,
            reason: i.status !== 'ok' ? `回执状态 ${i.status}` : (u.usable ? '接受' : u.reason),
          }
        }),
      objects,
    }
  })
  return {
    minute,
    endpoints,
    objects: endpoints.flatMap(e => e.objects),
    tasks: ledger.tasks,
    openTasks: ledger.tasks.filter(isOpenTask),
    decisions,
  }
}
