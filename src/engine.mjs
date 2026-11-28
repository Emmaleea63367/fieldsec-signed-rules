// 策略引擎：评估规则包是否生效、端点实际覆盖、合成对象的处置依据。
// 所有判定都对评估时刻（演练分钟）敏感：撤信、期限、回执都按分钟比较。

/** 签发方在指定时刻是否可信（考虑撤信范围与期限）。 */
export function isSignerTrusted(model, signer, packageId, minute) {
  if (!model.trust.has(signer)) return false
  for (const u of model.untrusts) {
    if (u.signer !== signer) continue
    if (u.package && u.package !== packageId) continue // 撤信范围只及指定包
    if (u.minute <= minute && (u.until == null || minute <= u.until)) return false
  }
  return true
}

/** 终端在指定时刻已持有的包（缓存 + 已到达）。 */
export function packagesOnHand(model, endpoint, minute) {
  const held = new Set(model.onHand.get(endpoint) ?? [])
  for (const a of model.arrivals) {
    if (a.endpoint === endpoint && a.minute <= minute) held.add(a.package)
  }
  return held
}

/**
 * 已缓存包在指定时刻对指定终端是否还能生效。
 * 需同时满足：签发关系可用（含撤信范围与期限）、组件支持该包格式、
 * 在包自身有效期内、增量包的准确基包在手且基包签发链可用。
 */
export function packageUsable(model, packageId, endpoint, minute) {
  const pkg = model.rulesets.get(packageId)
  if (!pkg) return { usable: false, reason: `未知规则包 ${packageId}` }
  if (!model.trust.has(pkg.signer)) {
    return { usable: false, reason: `签发方 ${pkg.signer} 不在信任列表` }
  }
  if (!isSignerTrusted(model, pkg.signer, packageId, minute)) {
    return { usable: false, reason: `签发方 ${pkg.signer} 的签发信任已在撤信范围内` }
  }
  const formats = model.compat.get(endpoint)
  if (formats && !formats.has(pkg.format)) {
    return { usable: false, reason: `终端组件不支持包格式 ${pkg.format}` }
  }
  if (pkg.notBefore != null && minute < pkg.notBefore) {
    return { usable: false, reason: `未到包生效时刻 ${pkg.notBefore}` }
  }
  if (pkg.notAfter != null && minute > pkg.notAfter) {
    return { usable: false, reason: `已超过包有效期限 ${pkg.notAfter}` }
  }
  // 增量包：以准确基包及可用的签发关系评估整包。
  const seen = new Set([packageId])
  let cursor = pkg
  while (cursor.base != null) {
    if (seen.has(cursor.base)) return { usable: false, reason: '基包链存在循环' }
    seen.add(cursor.base)
    if (!packagesOnHand(model, endpoint, minute).has(cursor.base)) {
      return { usable: false, reason: `缺少准确基包 ${cursor.base}，增量数据无法评估` }
    }
    const base = model.rulesets.get(cursor.base)
    if (!base) return { usable: false, reason: `基包 ${cursor.base} 无目录记录` }
    if (!isSignerTrusted(model, base.signer, base.id, minute)) {
      return { usable: false, reason: `基包 ${cursor.base} 的签发关系不可用` }
    }
    cursor = base
  }
  return { usable: true, reason: null }
}

/**
 * 终端在指定时刻的有效安装：有实际安装回执、且此刻仍能生效的最近一个包。
 * 撤信后同一签发方的老规则回滚不会生效（usable 判定已排除）。
 */
export function effectiveInstall(model, endpoint, minute) {
  const receipts = model.installs
    .filter(i => i.endpoint === endpoint && i.minute <= minute && i.status === 'ok')
    .sort((a, b) => a.minute - b.minute)
  for (let i = receipts.length - 1; i >= 0; i--) {
    if (packageUsable(model, receipts[i].package, endpoint, minute).usable) {
      return { receipt: receipts[i], package: receipts[i].package }
    }
  }
  return null
}

/** 端点对象出现过的、仍需作答的检查（误报撤销的规则不再要求作答）。 */
export function neededChecks(model, endpoint, minute) {
  const needed = new Set()
  for (const ev of allEvidence(model, endpoint, minute)) {
    if (isFalsePositive(model, ev.package, ev.rule, minute)) continue
    needed.add(ev.rule)
  }
  return needed
}

export function isFalsePositive(model, pkg, rule, minute) {
  return model.falsePositives.some(fp => fp.package === pkg && fp.rule === rule && fp.minute <= minute)
}

/** 端点当前实际覆盖：有效包、可作答/仍需/无法可靠作答的检查、是否受限模式。 */
export function coverage(model, endpoint, minute) {
  const eff = effectiveInstall(model, endpoint, minute)
  const covered = new Set(eff ? model.rulesets.get(eff.package).rules : [])
  const needed = neededChecks(model, endpoint, minute)
  const operable = [...needed].filter(r => covered.has(r))
  const unanswerable = [...needed].filter(r => !covered.has(r))
  return {
    effective: eff,
    covered: [...covered],
    needed: [...needed],
    operable,
    unanswerable,
    // 没有完整安全替代时只能按仍有覆盖的操作开启受限模式。
    restricted: unanswerable.length > 0,
  }
}

/** 端点截至指定时刻的扫描证据（起始信号 + check 事件），按分钟与录入顺序排列。 */
export function allEvidence(model, endpoint, minute = Infinity) {
  const checks = model.checks
    .filter(c => c.endpoint === endpoint)
    .map(c => ({ ...c, source: 'check' }))
  return [...model.signals.filter(s => s.endpoint === endpoint), ...checks]
    .filter(ev => ev.minute <= minute)
    .sort((a, b) => a.minute - b.minute || a.seq - b.seq)
}

/**
 * 单条证据在评估时刻的状态。
 * 命中（hit）只有被明确误报撤销才失效——撤信或回滚不能把检测结果变干净；
 * 放行（clear）只在产生它的包此刻仍生效时才算有效证据；
 * unknown 表示没有可信完成信号，永远不作放行证据。
 */
export function evidenceStatus(model, endpoint, ev, minute) {
  if (ev.result === 'unknown') return 'unknown'
  if (isFalsePositive(model, ev.package, ev.rule, minute)) return 'revoked-fp'
  const pkg = model.rulesets.get(ev.package)
  if (!pkg || !pkg.rules.includes(ev.rule)) return 'rule-not-covered'
  const effAt = effectiveInstall(model, endpoint, ev.minute)
  if (!effAt || effAt.package !== ev.package) return 'source-not-effective'
  if (ev.result === 'clear') {
    return packageUsable(model, ev.package, endpoint, minute).usable ? 'valid-clear' : 'stale-clear'
  }
  return 'standing-hit'
}

const RULE_VERDICT = { 'valid-clear': 'clear', 'standing-hit': 'positive' }

/**
 * 端点上各合成对象的当前处置：isolated（需隔离）/ review（复核处置）/ usable（可继续使用）。
 * 仅因检测范围缩小而失去阳性证据的对象保留复核处置；唯一依据被误报撤销的对象
 * 与仍有其他依据的对象区分开。
 */
export function evaluateObjects(model, endpoint, minute, cov = coverage(model, endpoint, minute)) {
  const covered = new Set(cov.covered)
  const byObject = new Map()
  for (const ev of allEvidence(model, endpoint, minute)) {
    if (!byObject.has(ev.object)) byObject.set(ev.object, [])
    byObject.get(ev.object).push(ev)
  }
  const objects = []
  for (const [id, evs] of [...byObject.entries()].sort()) {
    const evidence = evs.map(ev => ({ ...ev, status: evidenceStatus(model, endpoint, ev, minute) }))
    // 每条规则的当前结论由最新一条有效证据决定。
    const rules = {}
    for (const ev of evidence) {
      const verdict = RULE_VERDICT[ev.status]
      if (verdict) rules[ev.rule] = verdict
      else if (!(ev.rule in rules)) rules[ev.rule] = ev.status === 'revoked-fp' ? 'revoked' : 'none'
    }
    const positives = Object.keys(rules).filter(r => rules[r] === 'positive')
    const clears = Object.keys(rules).filter(r => rules[r] === 'clear')
    const nones = Object.keys(rules).filter(r => rules[r] === 'none')
    const revoked = Object.keys(rules).filter(r => rules[r] === 'revoked')
    const activePositives = positives.filter(r => covered.has(r))

    let disposition, summary
    if (activePositives.length > 0) {
      disposition = 'isolated'
      const hits = evidence.filter(e => e.status === 'standing-hit' && activePositives.includes(e.rule))
      summary = `${describe(hits.at(-1))} 的命中仍然有效，当前有效包 ${cov.effective.package} 覆盖该检查`
    } else if (positives.length > 0) {
      disposition = 'review'
      const hits = evidence.filter(e => e.status === 'standing-hit' && positives.includes(e.rule))
      summary = `${describe(hits.at(-1))} 的命中因检测范围缩小暂无法复核，不作放行`
    } else if (nones.length > 0) {
      disposition = 'review'
      const stale = evidence.filter(e => e.status === 'stale-clear')
      const unknown = evidence.filter(e => e.status === 'unknown')
      const parts = []
      if (stale.length) parts.push(`${describe(stale.at(-1))} 的历史 clear 来自已失效包，不作放行证据`)
      if (unknown.length) parts.push('未知扫描结果不作放行证据')
      if (!parts.length) parts.push('缺少有效扫描证据')
      summary = parts.join('；')
    } else if (clears.length > 0) {
      disposition = 'usable'
      const valid = evidence.filter(e => e.status === 'valid-clear')
      summary = `依据 ${describe(valid.at(-1))} 的有效 clear`
    } else if (revoked.length > 0 && evidence.some(e => e.status === 'revoked-fp' && e.result === 'hit')) {
      disposition = 'usable'
      const fp = evidence.find(e => e.status === 'revoked-fp' && e.result === 'hit')
      summary = `唯一命中依据 ${describe(fp)} 已因误报明确撤销，无其他依据`
    } else {
      disposition = 'review'
      summary = '无任何有效证据'
    }
    objects.push({
      endpoint, id, disposition, summary, rules,
      evidenceRules: Object.keys(rules).filter(r => rules[r] !== 'revoked'),
      evidence,
    })
  }
  return objects
}

function describe(ev) {
  return ev ? `${ev.package}/${ev.rule}@${ev.minute}` : ''
}
