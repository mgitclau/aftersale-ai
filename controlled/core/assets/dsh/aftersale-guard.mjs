// STUB copied from docs/research/dsh-prototype — replaced by the guard work (spec 3.5.0 §4).
// AfterSale guard — prototype Cordis plugin for DSH 0.3.0-rc.2 (research only, not product code).
// DSH has no per-command allow/ask/deny rules and no per-path read deny (docs/research/dsh.md Q4), so this plugin adds:
//   1. danger list on the pwsh/bash command text (OpenCode-style wildcards, last match wins, default allow|ask):
//        deny -> ctx.tools.guard()   (evaluated after every pre-execute listener AND after approval: nothing overrides it)
//        ask  -> 'tools/pre-execute' returns {kind:'ask'} -> DSH approval card (allow once / reject)
//   2. protected files/folders (HWiNFO key + folder) for read/read_image/write/edit/apply_patch/glob/grep and shell text.
// Loaded by absolute path from a --patch overlay:
//   - insert:
//       - id: aftersale-guard
//         name: 'C:/…/aftersale-guard.mjs'
//         config: { defaultAction: allow, rules: [{pattern: 'Remove-Item *', action: deny}, …],
//                   protectNames: ['HWiNFO64_KEY'], protectDirs: ['C:/Users/x/AppData/Local/AfterSale/tools/HWiNFO'] }

export const name = 'aftersale-guard'
export const inject = ['tools']

const SHELL_TOOLS = new Set(['pwsh', 'bash'])
const PATH_TOOLS = new Set(['read', 'read_image', 'write', 'edit'])
const SEARCH_TOOLS = new Set(['glob', 'grep'])

const norm = s => String(s ?? '').replace(/\\/g, '/').trim()

// OpenCode wildcard: * = any (incl. '/'), ? = one char, whole string, case-insensitive; "x *" also matches bare "x".
function compile(pattern) {
  const p = norm(pattern)
  const re = p.replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]')
  const tail = p.endsWith(' *') ? '|' + p.slice(0, -2).replace(/[.+^${}()|[\]]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]') : ''
  return new RegExp(`^(?:${re}${tail})$`, 'i')
}

// Naive PowerShell/cmd splitter: ; | && || newlines outside quotes. (OpenCode used a real PS scanner; this is weaker.)
function subCommands(text) {
  const out = []; let cur = ''; let q = null
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (q) { cur += c; if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; cur += c; continue }
    if (c === ';' || c === '\n' || c === '\r' || c === '|' || c === '&') {
      if ((c === '|' || c === '&') && text[i + 1] === c) i++
      if (cur.trim()) out.push(cur.trim()); cur = ''; continue
    }
    cur += c
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

export function apply(ctx, config = {}) {
  const rules = (config.rules ?? []).map(r => ({ action: r.action, re: compile(r.pattern), pattern: r.pattern }))
  const defaultAction = config.defaultAction === 'ask' ? 'ask' : 'allow'
  const names = (config.protectNames ?? []).map(n => norm(n).toLowerCase())
  const dirs = (config.protectDirs ?? []).map(d => norm(d).replace(/\/+$/, '').toLowerCase())

  const decideShell = (command) => {
    let worst = 'allow'; let hit = null
    for (const sub of subCommands(norm(command))) {
      let action = defaultAction; let by = null
      for (const r of rules) if (r.re.test(sub)) { action = r.action; by = r.pattern }   // last match wins
      if (action === 'deny') return { action, by, sub }
      if (action === 'ask' && worst !== 'ask') { worst = 'ask'; hit = { by, sub } }
    }
    return { action: worst, ...(hit ?? {}) }
  }
  const touchesProtected = (text) => {
    const t = norm(text).toLowerCase()
    return names.some(n => t.includes(n)) || dirs.some(d => t.includes(d))
  }
  const isAncestorOfProtected = (p) => {
    const t = norm(p).replace(/\/+$/, '').toLowerCase()
    return t !== '' && dirs.some(d => d === t || d.startsWith(t + '/'))
  }

  // Deny: a guard runs after pre-execute and after approval; it can only deny, so nothing can turn it into allow.
  ctx.tools.guard((exec) => {
    const a = exec.arguments ?? {}
    if (SHELL_TOOLS.has(exec.name)) {
      if (touchesProtected(a.command)) return { reason: 'Blocked by AfterSale policy: protected file (HWiNFO key). Do not try another way; tell the staff.' }
      const d = decideShell(a.command ?? '')
      if (d.action === 'deny') return { reason: `Blocked by AfterSale policy (danger list: "${d.by}"). Do not try another way; explain and wait for the staff.` }
    }
    if (PATH_TOOLS.has(exec.name) && touchesProtected(a.file_path)) return { reason: 'Blocked by AfterSale policy: protected file.' }
    if (exec.name === 'apply_patch' && touchesProtected(a.input)) return { reason: 'Blocked by AfterSale policy: protected file.' }
    if (SEARCH_TOOLS.has(exec.name)) {
      if (touchesProtected(a.pattern) || touchesProtected(a.include) || touchesProtected(a.path)) return { reason: 'Blocked by AfterSale policy: protected folder.' }
      const root = a.path ?? exec.agent?.cwd ?? ''
      if (isAncestorOfProtected(root)) return { reason: 'Blocked by AfterSale policy: this search would include a protected folder; search a narrower folder.' }
    }
    return undefined
  })

  // Ask: pre-execute waterfall; 'ask' goes to DSH's approval service (allow once / reject).
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (SHELL_TOOLS.has(exec.name)) {
      const d = decideShell(exec.arguments?.command ?? '')
      if (d.action === 'ask') {
        return { kind: 'ask', reason: `danger list: ${d.by ?? 'default'}`,
          displayReason: { en: `Needs approval (danger list: ${d.by ?? 'default'})`, zh: `需要确认（危险命令清单：${d.by ?? '默认'}）` } }
      }
    }
    return next()
  }, { prepend: true })

  ctx.logger?.info?.(`aftersale-guard: ${rules.length} rules, default ${defaultAction}, ${names.length + dirs.length} protected entries`)
}
