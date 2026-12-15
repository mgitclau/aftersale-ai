// AfterSale guard — Cordis plugin for DeepSeek Harness (DSH) 0.3.0-rc.2 (AfterSale 3.5.0, docs/spec-3.5.0.md §4).
//
// DSH has no per-command allow/ask/deny rules and no per-path read deny (docs/research/dsh.md Q4). This plugin adds:
//   1. the staff's danger list on the shell tools (`pwsh`, `bash`): OpenCode / 3.4.0 wildcards, last matching rule wins
//      per evaluated text, nothing matches → defaultAction; the whole command AND every sub-command found by a
//      PowerShell-aware splitter are evaluated; any deny → deny, else any ask → ask, else allow;
//   2. protected files/folders (the HWiNFO Pro licence key) for the file tools, the search tools, the shell text and
//      the Computer Use code text.
// Wiring (packages/core/tools/src in DSH):
//   deny → ctx.tools.guard(): runs after every `tools/pre-execute` listener AND after approval; a guard can only deny,
//          so nothing (no listener order, no "allow once") turns it into allow. Pre-execute also denies early so the
//          staff never sees an approval card for a call the guard would block anyway.
//   ask  → `tools/pre-execute` (prepended) returns {kind: 'ask'} → DSH's approval card (allow once / reject).
// Matching by text is best effort, exactly like 3.4.0: aliases are NOT expanded (`ri x` is only caught when `ri` is on
// the list), and variables, script files and code built at run time cannot be seen.
//
// Loaded by absolute path from the `--patch` overlay the controlled program writes (spec §3.3):
//   - insert:
//       - id: aftersale-guard
//         name: 'C:/…/conn-<rand>/aftersale-guard.mjs'
//         config: { defaultAction: allow|ask, rules: [{pattern, action}, …], protectNames: [HWiNFO64_KEY], protectDirs: ['C:/…/HWiNFO'] }
// Plain ESM, no dependencies, Node ≥ 24. The pure functions are exported for the tests (aftersale-guard.test.mjs).

export const name = 'aftersale-guard'
export const inject = ['tools']

const SHELL_TOOLS = new Set(['pwsh', 'bash'])
const FILE_TOOLS = { read: 'file_path', read_image: 'file_path', write: 'file_path', edit: 'file_path', str_replace_editor: 'path' }
const CHANGE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor']) // ask under defaultAction ask (3.4.0: edit = default)
const SEARCH_TOOLS = new Set(['glob', 'grep'])
const CODE_TOOLS = { cua_run_code: 'code' } // CU itself stays allowed (own per-app consent); only the protected check
const ACTIONS = new Set(['allow', 'ask', 'deny'])

const MAX_DEPTH = 12 // nested -Command / cmd /c / -EncodedCommand / blocks
const MAX_TEXTS = 4000 // evaluated texts per command; beyond that the command is "too complex" → ask

const MSG = {
  danger: p => `Blocked by AfterSale policy (danger list: "${p}"). Do not try another way to do this; tell the staff what you wanted to do and why, and wait for their decision.`,
  protected: 'Blocked by AfterSale policy (protected file). This file or folder is protected (it holds a licence key): do not read, list, search, copy or change it, and do not try another way.',
  ancestor: 'Blocked by AfterSale policy (protected file): this search would include a protected folder. Search a narrower folder that does not contain it.',
}
const ASK = {
  rule: p => ({ reason: `AfterSale danger list: ${p}`, displayReason: { en: `Needs approval (danger list: ${p})`, zh: `需要确认（危险命令清单：${p}）` } }),
  default: { reason: 'AfterSale default action: ask', displayReason: { en: 'Needs approval (default: commands that are not on the danger list ask too)', zh: '需要确认（默认：危险命令清单以外的命令也要确认）' } },
  fileChange: { reason: 'AfterSale default action: ask (file change)', displayReason: { en: 'Needs approval (default: file changes ask too)', zh: '需要确认（默认：修改文件也要确认）' } },
  undecodable: { reason: 'AfterSale: encoded command could not be decoded', displayReason: { en: 'Needs approval (an encoded command that cannot be checked)', zh: '需要确认（无法解码检查的编码命令）' } },
  complex: { reason: 'AfterSale: command too complex to check', displayReason: { en: 'Needs approval (command too complex to check)', zh: '需要确认（命令太复杂，无法检查）' } },
}
const ALLOW = Object.freeze({ action: 'allow' })

// ───────────────────────────── wildcards (OpenCode / 3.4.0 semantics) ─────────────────────────────
// `*` = any characters (incl. "/" and newlines), `?` = one character, whole-string, case-insensitive, `\` = `/`;
// a pattern ending in " *" also matches the bare command ("Clear-Disk *" matches "Clear-Disk").
// We also collapse runs of whitespace to one space on both sides (so "fsutil  volume dismount" cannot slip past
// "fsutil volume dismount*") — only stricter than OpenCode.

const normText = s => String(s ?? '').replace(/\\/g, '/').replace(/\s+/g, ' ').trim().toLowerCase()

// Iterative glob matcher (no regex): O(len(p)·len(t)) worst case, so a staff pattern like "*a*a*a*a*b" cannot hang.
function globMatch(p, t) {
  let pi = 0; let ti = 0; let star = -1; let mark = 0
  while (ti < t.length) {
    const c = p.charCodeAt(pi)
    if (pi < p.length && (c === 63 /* ? */ || c === t.charCodeAt(ti))) { pi++; ti++ } else if (c === 42 /* * */) { star = pi++; mark = ti } else if (star >= 0) { pi = star + 1; ti = ++mark } else return false
  }
  while (p.charCodeAt(pi) === 42) pi++
  return pi === p.length
}

// Both arguments already normalized (normText).
const matchNorm = (p, t) => globMatch(p, t) || (p.endsWith(' *') && globMatch(p.slice(0, -2), t))

/** OpenCode-compatible wildcard test on raw strings. */
export function wildcardMatch(pattern, text) {
  return matchNorm(normText(pattern), normText(text))
}

// Rule index: a text can only match a rule whose leading literal it starts with, or — for rules that start with a
// wildcard — whose longest literal run it contains. That literal is filed under its rarest 4-character piece (rarest
// among all literals), so no lookup bucket grows large even with tens of thousands of similar rules. Candidates are
// then checked from the last rule backwards, so the first hit is the "last matching rule".
const GRAM = 4
const gramAt = (s, i) => (((s.charCodeAt(i) * 31 + s.charCodeAt(i + 1)) * 31 + s.charCodeAt(i + 2)) * 31 + s.charCodeAt(i + 3)) | 0
function buildIndex(rules) {
  const prefix = new Map(); const lens = new Set(); const lits = new Map(); const always = []
  const add = (map, key, id) => { const l = map.get(key); if (l) l.push(id); else map.set(key, [id]) }
  rules.forEach((r, id) => {
    // The bare form of "x *" ("x") is a prefix of the full form, so its literals are required by both alternatives.
    const base = r.p.endsWith(' *') ? r.p.slice(0, -2) : r.p
    const lead = /^[^*?]+/.exec(base)
    if (lead) { add(prefix, lead[0], id); lens.add(lead[0].length); return }
    const runs = base.split(/[*?]+/).filter(Boolean)
    if (!runs.length) { always.push(id); return }
    add(lits, runs.reduce((a, b) => (b.length > a.length ? b : a)), id)
  })
  const freq = new Map()
  for (const lit of lits.keys()) for (let i = 0; i + GRAM <= lit.length; i++) { const g = gramAt(lit, i); freq.set(g, (freq.get(g) ?? 0) + 1) }
  const grams = new Map(); const short = []
  for (const [lit, ids] of lits) {
    if (lit.length < GRAM) { short.push({ lit, ids }); continue }
    let off = 0
    for (let i = 1; i + GRAM <= lit.length; i++) if (freq.get(gramAt(lit, i)) < freq.get(gramAt(lit, off))) off = i
    const g = gramAt(lit, off)
    const l = grams.get(g)
    const e = { lit, off, ids }
    if (l) l.push(e); else grams.set(g, [e])
  }
  return { prefix, lens: [...lens].sort((a, b) => a - b), grams, short, always }
}

/** Last rule matching one normalized text, or null. */
function lastMatch(policy, t) {
  const { rules, index } = policy
  const cand = []
  const push = ids => { for (const id of ids) cand.push(id) }
  for (const len of index.lens) {
    if (len > t.length) break
    const ids = index.prefix.get(t.slice(0, len))
    if (ids) push(ids)
  }
  if (index.grams.size) {
    const seen = new Set()
    for (let i = 0; i + GRAM <= t.length; i++) {
      const bucket = index.grams.get(gramAt(t, i))
      if (!bucket) continue
      for (const e of bucket) if (!seen.has(e) && i >= e.off && t.startsWith(e.lit, i - e.off)) { seen.add(e); push(e.ids) }
    }
  }
  for (const e of index.short) if (t.includes(e.lit)) push(e.ids)
  push(index.always)
  cand.sort((a, b) => b - a)
  let prev = -1
  for (const id of cand) {
    if (id === prev) continue
    prev = id
    if (matchNorm(rules[id].p, t)) return rules[id]
  }
  return null
}

// ───────────────────────────── config ─────────────────────────────

/**
 * Compile the plugin config once (at apply): normalized rules + index, protected names/dirs and their spellings.
 * @param config - {defaultAction, rules, protectNames, protectDirs} (spec §4.1).
 * @param opts.env - environment used to spell protected dirs with %VAR% / $env:VAR (default process.env).
 */
export function compile(config = {}, { env = globalThis.process?.env ?? {} } = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const defaultAction = String(cfg.defaultAction ?? '').trim().toLowerCase() === 'ask' ? 'ask' : 'allow'
  const rules = []
  for (const r of Array.isArray(cfg.rules) ? cfg.rules : []) {
    if (!r || typeof r.pattern !== 'string') continue
    const p = normText(r.pattern)
    if (!p) continue
    const a = String(r.action ?? '').trim().toLowerCase()
    rules.push({ pattern: r.pattern.trim(), action: ACTIONS.has(a) ? a : 'ask', p }) // unknown action → ask (fail safe)
  }
  return { defaultAction, rules, index: buildIndex(rules), protect: compileProtect(cfg, env) }
}

// ───────────────────────────── paths ─────────────────────────────

const SQ = "'\u2018\u2019\u201A\u201B" // PowerShell also accepts the typographic quotes
const DQ = '"\u201C\u201D\u201E'
const QUOTES = /['"\u2018-\u201E`]/g

// Lower-case, `\`→`/`, strip \\?\ and \\localhost\c$\, collapse "//", resolve "." and "..", no trailing "/".
function canonPath(p) {
  let s = String(p ?? '').trim().replace(/^["']+|["']+$/g, '').replace(/\\/g, '/').toLowerCase()
  s = s.replace(/^\/\/[?.]\//, '').replace(/^\/\/(?:localhost|127\.0\.0\.1|\.)\/([a-z])\$(?=\/|$)/, '$1:')
  const unc = s.startsWith('//')
  const rooted = s.startsWith('/') || /^[a-z]:(\/|$)/.test(s)
  const parts = []
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      const last = parts[parts.length - 1]
      if (last === undefined || last === '..') { if (!rooted) parts.push('..') } // relative: keep climbing; root: stays
      else if (!/^[a-z]:$/.test(last)) parts.pop() // C:/.. stays C:
      continue
    }
    parts.push(seg)
  }
  const body = parts.join('/')
  if (unc) return '//' + body
  if (s.startsWith('/')) return '/' + body
  return body
}
const isAbs = s => /^[a-z]:(\/|$)/.test(s) || s.startsWith('/')

const ENV_FORMS = {
  localappdata: ['$env:localappdata', '${env:localappdata}', '%localappdata%'],
  appdata: ['$env:appdata', '${env:appdata}', '%appdata%'],
  userprofile: ['$env:userprofile', '${env:userprofile}', '%userprofile%', '$home', '${home}', '$env:home', '%home%', '~'],
  temp: ['$env:temp', '${env:temp}', '%temp%', '$env:tmp', '${env:tmp}', '%tmp%', '$tmpdir', '${tmpdir}'],
  systemdrive: ['$env:systemdrive', '${env:systemdrive}', '%systemdrive%'],
}
const ENV_KEYS = { localappdata: ['LOCALAPPDATA'], appdata: ['APPDATA'], userprofile: ['USERPROFILE', 'HOME'], temp: ['TEMP', 'TMP', 'TMPDIR'], systemdrive: ['SYSTEMDRIVE'] }

function envGet(env, key) {
  if (!env) return undefined
  if (env[key] != null) return env[key]
  const k = Object.keys(env).find(x => x.toUpperCase() === key) // Windows env names are case-insensitive
  return k ? env[k] : undefined
}

function compileProtect(cfg, env) {
  const list = v => (Array.isArray(v) ? v : v == null ? [] : [v]).filter(x => typeof x === 'string' && x.trim())
  const names = [...new Set(list(cfg.protectNames).map(n => n.trim().replace(/\\/g, '/').toLowerCase()))]
  const dirs = [...new Set(list(cfg.protectDirs).map(canonPath).filter(Boolean))]
  // Values of the variables, from the environment and — in case DSH runs with a trimmed environment — derived from
  // the protected dirs themselves (C:/Users/<u>/AppData/Local/…).
  const vals = {}
  for (const v of Object.keys(ENV_FORMS)) {
    vals[v] = new Set()
    for (const k of ENV_KEYS[v]) { const x = envGet(env, k); if (x) vals[v].add(canonPath(x)) }
  }
  for (const d of dirs) {
    const m = /^([a-z]:)\/users\/([^/]+)(?:\/|$)/.exec(d)
    if (!m) continue
    const up = `${m[1]}/users/${m[2]}`
    vals.userprofile.add(up); vals.localappdata.add(up + '/appdata/local'); vals.appdata.add(up + '/appdata/roaming')
    vals.temp.add(up + '/appdata/local/temp'); vals.systemdrive.add(m[1])
  }
  const spell = d => {
    const out = new Set([d])
    for (const [v, forms] of Object.entries(ENV_FORMS)) {
      for (const val of vals[v]) {
        if (!val || !(d === val || d.startsWith(val + '/'))) continue
        for (const f of forms) out.add(f + d.slice(val.length))
      }
    }
    const drive = /^([a-z]):(\/.*)?$/.exec(d)
    if (drive) out.add(`${drive[1]}$${drive[2] ?? ''}`) // \\host\c$\…
    // also without quotes, for the quote-stripped text variant (C:/Users/O'Neil/… → C:/Users/ONeil/…)
    for (const x of [...out]) out.add(x.replace(QUOTES, ''))
    return [...out]
  }
  // %VAR% / $env:VAR / ~ → value, for paths written with wildcards or 8.3 names (see expandEnv)
  const envForms = []
  for (const [v, forms] of Object.entries(ENV_FORMS)) {
    const values = [...vals[v]].filter(Boolean)
    if (!values.length) continue
    for (const f of forms) {
      const re = f === '~' ? /(^|[\s'"(=,;|&])~(?=\/|$|[\s'"),;|])/g : new RegExp(f.replace(/[$%{}]/g, '\\$&') + '(?![\\w:])', 'g')
      envForms.push({ tilde: f === '~', re, values })
    }
  }
  return {
    names: [...new Set(names.flatMap(n => [n, n.replace(QUOTES, '')]))].filter(Boolean),
    dirs: dirs.map(d => ({ dir: d, segs: d.split('/').filter(Boolean), spellings: spell(d) })),
    envForms,
  }
}

// Lower-case text with %VAR% / $env:VAR / ${env:VAR} / $HOME / ~ replaced by their values (one variant per value
// when the environment and the protected dirs disagree).
function expandEnv(protect, t) {
  if (!protect.envForms?.length || !/[$%~]/.test(t)) return [t]
  const out = []
  for (let pick = 0; pick < 2; pick++) {
    let x = t; let more = false
    for (const f of protect.envForms) {
      const val = f.values[Math.min(pick, f.values.length - 1)]
      if (f.values.length > 1) more = true
      x = x.replace(f.re, f.tilde ? (m, a) => a + val : () => val)
    }
    if (!out.includes(x)) out.push(x)
    if (!more) break
  }
  return out
}

// One path segment written with wildcards (* ? [..], PowerShell / ripgrep) or as an 8.3 short name (PROGRA~1): could
// it name the real segment `d`? Unknown syntax counts as yes.
const FUZZY = /[*?[{]|~\d/
function segGlob(p, d) {
  if (p.includes('{')) return true
  let re = '^'
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const e = p.indexOf(']', i + 2)
      if (e < 0) { re += '\\['; continue }
      const body = p.slice(i + 1, e)
      re += /^[!^]/.test(body) ? '.' : '[' + body.replace(/\\/g, '\\\\') + ']'
      i = e
    } else re += c.replace(/[.+^$()|\\\]]/, '\\$&')
  }
  try { return new RegExp(re + '$', 's').test(d) } catch { return true }
}
function segCould(p, d) {
  if (p === d) return true
  if (/~\d/.test(p)) { // 8.3: first characters of the long name (spaces and dots dropped) + ~N, extension cut to 3
    const dot = p.lastIndexOf('.')
    const base = dot > p.search(/~\d/) ? p.slice(0, dot) : p
    const ext = dot > p.search(/~\d/) ? p.slice(dot + 1) : ''
    const short = base.slice(0, base.search(/~\d/))
    const ddot = d.lastIndexOf('.')
    const dbase = (ext && ddot > 0 ? d.slice(0, ddot) : d).replace(/[\s.]/g, '')
    if (!segGlob(short + '*', dbase)) return false
    return !ext || (ddot > 0 && segGlob(ext + '*', d.slice(ddot + 1)))
  }
  return FUZZY.test(p) && segGlob(p, d)
}

// Align a path's segments with a protected dir's segments ("**" = any number of segments): every way the path could
// be the dir itself ('dir'), something inside it ('inside', with the segments below it) or above it ('ancestor', with
// the dir's segments still to go).
function align(ps, ds) {
  const out = []; const seen = new Set()
  const walk = (pi, di) => {
    const key = pi * 4096 + di
    if (seen.has(key)) return
    seen.add(key)
    if (di === ds.length) { out.push({ kind: pi === ps.length ? 'dir' : 'inside', tail: ps.slice(pi) }); return }
    if (pi === ps.length) { out.push({ kind: 'ancestor', rest: ds.slice(di) }); return }
    if (ps[pi] === '**') { walk(pi + 1, di); walk(pi, di + 1); return }
    if (segCould(ps[pi], ds[di])) walk(pi + 1, di + 1)
  }
  walk(0, 0)
  return out
}

// Shell text: absolute paths written with wildcards or 8.3 names that could reach a protected dir. Same verdicts as
// for the literal dir: the dir itself (except as -HwinfoDir) or a wildcard / 8.3 / variable below it → protected; one
// explicit file name below it → fine.
function fuzzyTouches(protect, v) {
  if (!protect.dirs.length || !FUZZY.test(v)) return false
  for (const x of expandEnv(protect, v)) {
    for (const m of x.matchAll(/[^\s'"\u2018-\u201E`;|&(){}<>,+=]+/g)) {
      const tok = m[0].replace(/^-[a-z]+:/, '')
      if (!tok.includes('/') || !FUZZY.test(tok)) continue
      const sp = canonPath(tok)
      if (!isAbs(sp) && !sp.startsWith('//')) continue
      const ps = sp.split('/').filter(Boolean)
      for (const d of protect.dirs) {
        for (const r of align(ps, d.segs)) {
          if (r.kind === 'ancestor') continue
          if (!r.tail.length) { if (!/-hwinfodir[\s:='"\u2018-\u201E]*$/.test(x.slice(Math.max(0, m.index - 24), m.index))) return true; continue }
          if (r.tail.some(t => FUZZY.test(t) || /[$%]/.test(t))) return true
        }
      }
    }
  }
  return false
}

// Characters that end a path inside shell text.
const PATH_END = /[\s'"\u2018-\u201E`;|&(){}<>,+=]/
const WILD_OR_DYNAMIC = /[*?[$%{]/

// Collapse "//", resolve "/./" and "/x/../" inside a whole text (not just one path).
function squash(t) {
  let s = t.replace(/\/{2,}/g, '/').replace(/\/\.(?=\/|$|[\s'"`;|)])/g, '')
  for (let i = 0; i < 64; i++) {
    const n = s.replace(/\/(?!\.\.(?:\/|$))[^/\s'"`;|&()<>,]+\/\.\.(?=\/|$|[\s'"`;|&()<>,])/, '')
    if (n === s) break
    s = n
  }
  return s
}

// Spellings of the text to look for protected names/dirs in: as written (lower-case, `\`→`/`, PowerShell '' → '),
// and with quotes / backticks / string concatenation removed and Join-Path / [IO.Path]::Combine flattened.
function protectVariants(text) {
  const v1 = squash(String(text ?? '').toLowerCase().replace(/\\/g, '/').replace(/''/g, "'"))
  const v2 = squash(v1
    .replace(/`(?=[^\r\n])/g, '')
    .replace(/(['"\u2018-\u201E])\s*\+\s*(['"\u2018-\u201E])/g, '')
    .replace(QUOTES, '')
    .replace(/join-path\s+(?:-path\s+)?(\S+?)\s+(?:-childpath\s+)?([^\s;|)]+)/g, '$1/$2')
    .replace(/::combine\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)/g, '$1/$2'))
  return v1 === v2 ? [v1] : [v1, v2]
}

// Shell / code text: a protected name anywhere → protected. A protected dir is protected when it is used as a folder
// (dir alone: `Get-ChildItem <dir>`, `Join-Path '<dir>' …`, `$d = '<dir>'`) or with a wildcard / variable after it
// (`<dir>\*`, `<dir>\$f`). Naming one explicit file in it (`<dir>\HWiNFO64.exe`) is fine — the AfterSale system rules
// start HWiNFO that way — and so is the dir as the value of `-HwinfoDir` (the stress-test script's parameter).
function textTouchesProtected(protect, text) {
  if (!protect || (!protect.names.length && !protect.dirs.length) || text == null) return false
  for (const v of protectVariants(text)) {
    for (const n of protect.names) if (v.includes(n)) return true
    for (const d of protect.dirs) {
      for (const sp of d.spellings) {
        for (let i = v.indexOf(sp); i >= 0; i = v.indexOf(sp, i + 1)) {
          const after = v[i + sp.length]
          if (after === undefined || PATH_END.test(after)) {
            if (!/-hwinfodir[\s:='"\u2018-\u201E]*$/.test(v.slice(Math.max(0, i - 24), i))) return true
            continue
          }
          if (after !== '/') continue // a longer name (…/HWiNFO2): another folder
          let j = i + sp.length + 1
          while (j < v.length && !PATH_END.test(v[j])) j++
          const rest = v.slice(i + sp.length + 1, j)
          if (rest === '' || WILD_OR_DYNAMIC.test(rest) || /~\d/.test(rest)) return true
        }
      }
    }
    if (fuzzyTouches(protect, v)) return true
  }
  return false
}

// A file-tool path / search argument mentions a protected name, or a protected dir (any spelling) as a path prefix.
function mentions(protect, value) {
  if (value == null || typeof value !== 'string') return false
  const v = squash(value.toLowerCase().replace(/\\/g, '/'))
  if (protect.names.some(n => v.includes(n))) return true
  for (const d of protect.dirs) {
    for (const sp of d.spellings) {
      for (let i = v.indexOf(sp); i >= 0; i = v.indexOf(sp, i + 1)) {
        const after = v[i + sp.length]
        if (after === undefined || after === '/' || PATH_END.test(after)) return true
      }
    }
  }
  return false
}

// Where a path points relative to the protected dirs: 'inside' (the dir itself or below it), or a list of dirs it is
// an ancestor of (with the remaining segments down to each dir). Relative paths resolve against cwd; without a cwd
// they are judged by shape (see below).
function locate(protect, p, cwd) {
  const out = { inside: false, ancestorOf: [] }
  const raws = expandEnv(protect, String(p ?? '').trim().replace(/\\/g, '/').toLowerCase())
  for (const raw of raws) {
    let s = canonPath(raw)
    if (!isAbs(s) && !s.startsWith('//') && cwd) s = canonPath(String(cwd) + '/' + raw)
    if (isAbs(s) || s.startsWith('//')) {
      // segment by segment, so wildcards (…/tools/*) and 8.3 names (…/HWINFO~1) count too
      const ps = s.split('/').filter(Boolean)
      for (const d of protect.dirs) {
        for (const r of align(ps, d.segs)) {
          if (r.kind === 'ancestor') out.ancestorOf.push(r.rest)
          else out.inside = true
        }
      }
    } else relativeShape(protect, s, out)
  }
  return out
}

function relativeShape(protect, s, out) {
  // Relative path, unknown working folder. The protected dir is not inside the DSH workspace, so a relative path can
  // only reach it as  [../…/]<a tail of the dir's segments>/… ; and it can only be an ancestor as
  // [../…/]<a run of the dir's segments that stops above the dir>, or as nothing but "..".
  const segs = s.split('/').filter(x => x && x !== '.')
  let k = 0
  while (segs[k] === '..') k++
  const rest = segs.slice(k)
  for (const d of protect.dirs) {
    const ds = d.segs
    for (let j = 0; j < ds.length; j++) {
      const tail = ds.slice(j)
      if (rest.length >= tail.length && tail.every((x, i) => segCould(rest[i], x))) { out.inside = true; break }
    }
    if (out.inside) continue
    if (!rest.length) { if (k > 0) out.ancestorOf.push(null); continue } // "../.." — unknown depth
    for (let j = 0; j + rest.length < ds.length; j++) {
      if (rest.every((x, i) => segCould(x, ds[j + i]))) out.ancestorOf.push(ds.slice(j + rest.length))
    }
  }
}

// Could a search from an ancestor root, filtered by a glob (glob's `pattern` / grep's `include`), reach into a dir
// `rel` segments below the root? Ripgrep globs: no "/" (besides a trailing one) = basename at any depth.
function canReach(filter, rel) {
  if (rel === null) return true
  if (filter == null || filter === '') return true
  const f = String(filter).replace(/\\/g, '/').toLowerCase().replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (f.startsWith('!') || !f.includes('/')) return true
  const ps = f.split('/').filter(Boolean)
  const seen = new Set()
  const walk = (pi, di) => {
    if (di === rel.length) return true
    if (pi === ps.length) return false
    const key = pi * 1000 + di
    if (seen.has(key)) return false
    seen.add(key)
    const seg = ps[pi]
    if (seg === '**') return walk(pi + 1, di) || walk(pi, di + 1)
    if (/[{[]/.test(seg) || globMatch(seg, rel[di])) return walk(pi + 1, di + 1)
    return false
  }
  return walk(0, 0)
}

const denyProtected = () => ({ action: 'deny', kind: 'protected', reason: MSG.protected })

function checkFilePath(protect, p, cwd) {
  if (typeof p !== 'string' || !p.trim()) return null
  if (mentions(protect, p) || locate(protect, p, cwd).inside) return denyProtected()
  return null
}

/**
 * Decide a file or search tool call against the protected names/dirs (deny | allow).
 * @param policy - compile() result.
 * @param tool - read | read_image | write | edit | str_replace_editor | apply_patch | glob | grep.
 * @param args - the tool arguments.
 * @param opts.cwd - the session's working folder (relative paths and the default search root).
 */
export function decidePath(policy, tool, args, { cwd } = {}) {
  const protect = policy.protect
  const a = args && typeof args === 'object' ? args : {}
  // 3.4.0 gave OpenCode `edit: <defaultAction>`: with defaultAction ask every file change asks (after the protected
  // check, which denies); reads and searches never asked.
  const change = CHANGE_TOOLS.has(tool) && !(tool === 'str_replace_editor' && a.command === 'view')
  const fallback = change && policy.defaultAction === 'ask' ? { action: 'ask', kind: 'default', ...ASK.fileChange } : ALLOW
  if (!protect.names.length && !protect.dirs.length) return FILE_TOOLS[tool] || tool === 'apply_patch' ? fallback : ALLOW
  if (FILE_TOOLS[tool]) return checkFilePath(protect, a[FILE_TOOLS[tool]], cwd) ?? fallback
  if (tool === 'apply_patch') {
    const input = typeof a.input === 'string' ? a.input : ''
    for (const m of input.matchAll(/^\s*\*\*\*\s*(?:add file|update file|delete file|move to)\s*:\s*(.+?)\s*$/gim)) {
      const d = checkFilePath(protect, m[1], cwd)
      if (d) return d
    }
    return fallback
  }
  if (SEARCH_TOOLS.has(tool)) {
    for (const v of [a.path, a.pattern, a.include]) if (mentions(protect, v)) return denyProtected()
    const root = typeof a.path === 'string' && a.path.trim() ? a.path : cwd
    if (root == null) return ALLOW // no path and no known workspace: the default workspace never contains the dir
    const where = locate(protect, root, typeof a.path === 'string' && a.path.trim() ? cwd : undefined)
    if (where.inside) return denyProtected()
    const filter = tool === 'glob' ? a.pattern : a.include
    if (where.ancestorOf.some(rel => canReach(filter, rel))) return { action: 'deny', kind: 'protected', reason: MSG.ancestor }
    return ALLOW
  }
  return ALLOW
}

// ───────────────────────────── shell splitter ─────────────────────────────
// Three dialects share one "sink" that collects the evaluated texts:
//   texts   — every whole code text (the command, -Command / cmd /c / -EncodedCommand bodies, …) and every
//             sub-command (with a few normalized variants, see addSub); isSub[n] marks the sub-commands: only they
//             fall back to defaultAction, a whole text only counts when a rule explicitly matches it;
//   sources — the whole code texts again, for the protected names/dirs check;
//   undecodable / complex flags → ask.

function newSink() {
  return { texts: [], norms: [], isSub: [], index: new Map(), sources: [], vars: new Map(), undecodable: false, complex: false }
}

// Adds one evaluated text (deduplicated); `sub` marks it as a sub-command (also when it was added as a whole first).
function addText(sink, text, sub) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!t) return
  const k = normText(t)
  const at = sink.index.get(k)
  if (at !== undefined) { if (sub) sink.isSub[at] = true; return }
  if (sink.index.size >= MAX_TEXTS) { sink.complex = true; return }
  sink.index.set(k, sink.texts.length)
  sink.texts.push(t); sink.norms.push(k); sink.isSub.push(!!sub)
}

function addSource(sink, text, dialect, depth) {
  if (text == null || !String(text).trim()) return
  if (depth > MAX_DEPTH) { sink.complex = true; return }
  sink.sources.push({ text: String(text), dialect })
  addText(sink, text, false)
  if (dialect === 'cmd') scanCmd(String(text), 0, null, sink, depth)
  else if (dialect === 'bash') scanBash(String(text), 0, null, sink, depth)
  else scanPwsh(String(text), 0, null, sink, depth, true)
}

// A sub-command plus the normalized spellings that PowerShell / cmd / bash would execute the same way.
function addSub(sink, text, dialect) {
  addText(sink, text, true)
  if (dialect === 'pwsh') {
    // R`emove-Item → Remove-Item (outside strings a backtick only escapes the next character)
    if (text.includes('`')) addText(sink, stripBackticks(text), true)
    // & 'C:\x\tool.exe' args / &"x" / . .\x.ps1 → C:\x\tool.exe args
    const op = callOperator(text)
    if (op) addText(sink, unquoteFirst(text.slice(op), 'pwsh'), true)
  } else if (dialect === 'cmd') {
    let t = text.replace(/^@+/, '')
    if (t.includes('^')) t = t.replace(/\^(.)/g, '$1') // r^d /s → rd /s
    addText(sink, t, true)
    const doPart = /\bdo\s+(.+)$/is.exec(t) // for … do <command>
    if (doPart) addText(sink, doPart[1], true)
  } else if (dialect === 'bash') {
    addText(sink, unquoteFirst(text, 'bash'), true)
  }
}

// PowerShell text with the escaping backticks outside strings removed (`\n continuation → space).
function stripBackticks(t) {
  let out = ''
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (SQ.includes(c)) { const e = skipSingle(t, i); out += t.slice(i, e); i = e - 1; continue }
    if (DQ.includes(c)) { const e = skipDouble(t, i, newSink(), 0, false); out += t.slice(i, e); i = e - 1; continue }
    if (c === '`') { const n = t[i + 1] ?? ''; out += isNl(n) ? ' ' : n; i++; continue }
    out += c
  }
  return out
}

// Length of a leading PowerShell call operator (`&`, `& `, `. `), else 0.
function callOperator(text) {
  const m = /^(?:&(?!&)|\.(?=\s))\s*/.exec(text)
  return m && m[0].length < text.length ? m[0].length : 0
}

function unquoteFirst(text, dialect) {
  const ws = words(text, dialect)
  if (!ws.length || !ws[0].quoted) return text
  return ws[0].value + text.slice(ws[0].end)
}

const isSpace = c => c === ' ' || c === '\t' || c === '\f' || c === '\v' || c === '\u00a0'
const isNl = c => c === '\n' || c === '\r'

// ---------- PowerShell ----------

const PS_KEYWORDS = new Set(['if', 'elseif', 'else', 'switch', 'foreach', 'for', 'while', 'do', 'until', 'try', 'catch', 'finally', 'trap', 'function', 'filter', 'workflow', 'configuration', 'param', 'begin', 'process', 'end', 'dynamicparam', 'data', 'class', 'enum', 'using', 'break', 'continue'])
const PS_PREFIX_KEYWORDS = new Set(['return', 'throw', 'exit'])

// Skip a '…' string (''-escaped) starting at i; returns the index after it.
function skipSingle(t, i) {
  for (let j = i + 1; j < t.length; j++) {
    if (SQ.includes(t[j])) { if (SQ.includes(t[j + 1])) { j++; continue } return j + 1 }
  }
  return t.length
}

// Skip a "…" string starting at i (backtick and "" escapes); $( … ) inside is code and is scanned.
function skipDouble(t, i, sink, depth, emit) {
  for (let j = i + 1; j < t.length; j++) {
    const c = t[j]
    if (c === '`') { j++; continue }
    if (DQ.includes(c)) { if (DQ.includes(t[j + 1])) { j++; continue } return j + 1 }
    if (c === '$' && t[j + 1] === '(') { j = scanPwsh(t, j + 2, ')', sink, depth + 1, emit); continue }
    if (c === '$' && t[j + 1] === '{') { const e = t.indexOf('}', j); j = e < 0 ? t.length : e; continue }
  }
  return t.length
}

// @' … '@ / @" … "@ here-string starting at i (the caller checked that a newline follows the opener).
function skipHere(t, i, sink, depth, emit) {
  const q = t[i + 1]
  const dq = DQ.includes(q)
  let j = t.indexOf('\n', i)
  while (j >= 0 && j < t.length) {
    // closing quote + @ at the start of a line (leading blanks tolerated: ending early only makes us stricter)
    const m = /^[ \t]*(['"\u2018-\u201E])@/.exec(t.slice(j + 1, j + 64))
    if (m && (SQ.includes(m[1]) ? !dq : dq)) {
      if (dq) scanHereBody(t.slice(i + 2, j), sink, depth, emit)
      return j + 1 + m[0].length
    }
    j = t.indexOf('\n', j + 1)
  }
  if (dq) scanHereBody(t.slice(i + 2), sink, depth, emit)
  return t.length
}
function scanHereBody(body, sink, depth, emit) {
  for (let j = 0; j < body.length; j++) {
    if (body[j] === '`') { j++; continue }
    if (body[j] === '$' && body[j + 1] === '(') j = scanPwsh(body, j + 2, ')', sink, depth + 1, emit)
  }
}
const hereOpens = (t, i) => /^[ \t]*\r?\n/.test(t.slice(i + 2, i + 66))

/**
 * Scan PowerShell statements from `pos` until `closer` (or the end); emits sub-commands into `sink`.
 * Nested blocks — { }, ( ), $( ), @( ), @{ }, $( ) inside "…" — are scanned recursively as their own statement
 * lists, so every pipeline element at every depth becomes a sub-command. `[ … ]` (types, indexes, attributes) is
 * skipped. Returns the index after the closer.
 */
function scanPwsh(t, pos, closer, sink, depth, emit, mode) {
  if (depth > MAX_DEPTH) { sink.complex = true; return t.length }
  const segs = []
  let start = pos; let i = pos; let pipeFrom = null
  const cut = (end, sep) => {
    segs.push({ text: t.slice(start, end), pipeFrom })
    pipeFrom = sep === '|' ? segs.length - 1 : null
  }
  while (i < t.length) {
    const c = t[i]
    if (closer && c === closer) break
    if (SQ.includes(c)) { i = skipSingle(t, i); continue }
    if (DQ.includes(c)) { i = skipDouble(t, i, sink, depth, emit); continue }
    if (c === '`') { i += 2; continue }
    if (c === '@' && (SQ.includes(t[i + 1]) || DQ.includes(t[i + 1])) && hereOpens(t, i)) { i = skipHere(t, i, sink, depth, emit); continue }
    const tokenStart = i === pos || /[\s;|&({]/.test(t[i - 1])
    if (c === '#' && tokenStart) { while (i < t.length && !isNl(t[i])) i++; continue }
    if (c === '<' && t[i + 1] === '#' && tokenStart) { const e = t.indexOf('#>', i + 2); i = e < 0 ? t.length : e + 2; continue }
    if (c === '$' && t[i + 1] === '{') { const e = t.indexOf('}', i); i = e < 0 ? t.length : e + 1; continue } // ${env:x}
    if (c === '@' && t[i + 1] === '{') { i = scanPwsh(t, i + 2, '}', sink, depth + 1, emit, 'hash'); continue }
    if (c === '{') { i = scanPwsh(t, i + 1, '}', sink, depth + 1, emit); continue }
    if (c === '(') { i = scanPwsh(t, i + 1, ')', sink, depth + 1, emit); continue } // also $( and @(
    if (c === '[') {
      const e = skipBracket(t, i)
      i = e < 0 ? i + 1 : e
      continue
    }
    if (c === ';' || isNl(c)) { cut(i, ';'); start = ++i; continue }
    if (c === '|') { const two = t[i + 1] === '|'; cut(i, two ? '||' : '|'); i += two ? 2 : 1; start = i; continue }
    if (c === '&') {
      if (t[i + 1] === '&') { cut(i, '&&'); i += 2; start = i; continue }
      const before = t.slice(start, i)
      if (!before.trim() || /[<>]$/.test(before)) { i++; continue } // call operator, or 2>&1
      cut(i, '&'); start = ++i; continue // PowerShell 7 background operator
    }
    i++
  }
  cut(Math.min(i, t.length), ';')
  if (emit) {
    for (const s of segs) {
      const up = s.pipeFrom !== null ? segs[s.pipeFrom]?.text : null
      psSegment(s.text, sink, depth, up, mode)
    }
  }
  return i < t.length ? i + 1 : t.length
}

// `[` … `]` (type literal, index, attribute): returns the index after `]`, or -1 when no `]` closes it before a
// statement separator (then it is an ordinary character — a lone `[` must not hide the commands after it).
function skipBracket(t, i) {
  let d = 0
  for (let j = i; j < t.length; j++) {
    const c = t[j]
    if (SQ.includes(c)) { j = skipSingle(t, j) - 1; continue }
    if (DQ.includes(c)) { j = skipDouble(t, j, newSink(), 0, false) - 1; continue }
    if (c === '`') { j++; continue }
    if (c === '[') d++
    else if (c === ']' && --d === 0) return j + 1
    else if (c === ';' || c === '|' || isNl(c) || c === '{' || c === '}') return -1
  }
  return -1
}

// Index of the first `=` at nesting depth 0 outside strings (PowerShell comparisons never use `=`).
function topLevelEq(s) {
  let d = 0
  for (let j = 0; j < s.length; j++) {
    const c = s[j]
    if (SQ.includes(c)) { j = skipSingle(s, j) - 1; continue }
    if (DQ.includes(c)) { j = skipDouble(s, j, newSink(), 0, false) - 1; continue }
    if (c === '`') { j++; continue }
    if ('([{'.includes(c)) d++
    else if (')]}'.includes(c)) d--
    else if (c === '=' && d === 0) return j
  }
  return -1
}

// Value of a string expression made only of literals ('a' + "b"), else null.
function literalValue(s) {
  const ws = words(s.trim().replace(/^\((.*)\)$/s, '$1'), 'pwsh')
  if (!ws.length) return null
  let out = ''
  for (let k = 0; k < ws.length; k++) {
    if (k % 2 === 1) { if (ws[k].raw !== '+') return null; continue }
    if (!ws[k].quoted) return null
    out += ws[k].value
  }
  return out
}

function psSegment(raw, sink, depth, up, mode) {
  const s = raw.trim()
  if (!s) return
  if (mode === 'hash') { // @{ key = value; … }: only the values are code
    const eq = topLevelEq(s)
    if (eq >= 0) psSegment(s.slice(eq + 1), sink, depth, null)
    return
  }
  // $x = …, [int]$x = …, $a, $b = …, $x += …: evaluate the right-hand side (remember simple string literals so that
  // `iex $x` / `-EncodedCommand $x` / `& $x` can be followed).
  if (/^[[$]/.test(s)) {
    const eq = topLevelEq(s)
    if (eq > 0 && /^(?:\[[^\]]*\]\s*)*\$[^\s=]*(?:\s*,\s*\$[^\s=,]*)*\s*(?:[+\-*/%]|\?\?)?$/.test(s.slice(0, eq))) {
      const lhs = /\$(\{[^}]*\}|[\w:]+)/.exec(s.slice(0, eq))
      const val = literalValue(s.slice(eq + 1))
      if (lhs && val !== null) sink.vars.set(lhs[1].toLowerCase(), val)
      psSegment(s.slice(eq + 1), sink, depth, null)
      return
    }
  }
  const fin = /^\$[\w:]+\s+in\s+([\s\S]+)$/i.exec(s) // foreach ($f in <pipeline>)
  if (fin) { psSegment(fin[1], sink, depth, null); return }
  const w0 = (/^[A-Za-z]+/.exec(s)?.[0] ?? '').toLowerCase()
  if (w0 && (s.length === w0.length || /[\s({]/.test(s[w0.length]))) {
    if (PS_PREFIX_KEYWORDS.has(w0)) { psSegment(s.slice(w0.length), sink, depth, null); return }
    if (PS_KEYWORDS.has(w0)) return // a block statement: its ( ) and { } bodies were scanned already
  }
  // An expression ($x.Count, (Get-Item x).Length, 'text', 42, -not …, { … }) is not a command; its nested bodies
  // were scanned already. OpenCode's scanner did not count these as resources either.
  if (/^[$([@{0-9!\-'"\u2018-\u201E]/.test(s)) {
    if (/\[\s*(?:system\.management\.automation\.)?scriptblock\s*\]\s*::\s*create/i.test(s)) scanLiterals(s, sink, depth)
    return
  }
  addSub(sink, s, 'pwsh')
  nested(s, 'pwsh', sink, depth, up)
}

// ---------- cmd.exe ----------

function scanCmd(t, pos, closer, sink, depth) {
  if (depth > MAX_DEPTH) { sink.complex = true; return t.length }
  const segs = []
  let start = pos; let i = pos; let q = false; let pipeFrom = null
  const cut = (end, sep) => { segs.push({ text: t.slice(start, end), pipeFrom }); pipeFrom = sep === '|' ? segs.length - 1 : null }
  while (i < t.length) {
    const c = t[i]
    if (q) { if (c === '"') q = false; else if (isNl(c)) q = false; i++; continue }
    if (c === '"') { q = true; i++; continue }
    if (c === '^') { i += 2; continue }
    if (closer && c === closer) break
    if (c === '(') { i = scanCmd(t, i + 1, ')', sink, depth + 1); continue } // ( a & b ): also emitted on their own
    if (isNl(c)) { cut(i, ';'); start = ++i; continue }
    if (c === '|') { const two = t[i + 1] === '|'; cut(i, two ? '||' : '|'); i += two ? 2 : 1; start = i; continue }
    if (c === '&') {
      if (/[<>]$/.test(t.slice(start, i))) { i++; continue } // 2>&1
      const two = t[i + 1] === '&'
      cut(i, '&'); i += two ? 2 : 1; start = i; continue
    }
    i++
  }
  cut(Math.min(i, t.length), ';')
  for (const s of segs) {
    const text = s.text.trim()
    if (!text) continue
    addSub(sink, text, 'cmd')
    nested(text.replace(/^@+/, ''), 'cmd', sink, depth, s.pipeFrom !== null ? segs[s.pipeFrom]?.text : null)
  }
  return i < t.length ? i + 1 : t.length
}

// ---------- bash (DSH's shell tool on macOS / Linux) ----------

const BASH_KEYWORDS_SKIP = new Set(['fi', 'done', 'esac', 'for', 'case', 'select', 'function', 'in', '{', '}', '((', '[['])
const BASH_KEYWORDS_PREFIX = new Set(['if', 'elif', 'then', 'else', 'while', 'until', 'do', '!', 'time'])
const BASH_WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'builtin', 'exec', 'nohup', 'nice', 'time', 'xargs', 'stdbuf', 'timeout'])

function scanBash(t, pos, closer, sink, depth) {
  if (depth > MAX_DEPTH) { sink.complex = true; return t.length }
  const segs = []
  let start = pos; let i = pos; let pipeFrom = null
  const cut = (end, sep) => { segs.push({ text: t.slice(start, end), pipeFrom }); pipeFrom = sep === '|' ? segs.length - 1 : null }
  while (i < t.length) {
    const c = t[i]
    if (closer && c === closer) break
    if (c === "'") { const e = t.indexOf("'", i + 1); i = e < 0 ? t.length : e + 1; continue }
    if (c === '$' && t[i + 1] === "'") { let j = i + 2; while (j < t.length && t[j] !== "'") j += t[j] === '\\' ? 2 : 1; i = j + 1; continue }
    if (c === '"') {
      let j = i + 1
      while (j < t.length && t[j] !== '"') {
        if (t[j] === '\\') { j += 2; continue }
        if (t[j] === '$' && t[j + 1] === '(') { j = scanBash(t, j + 2, ')', sink, depth + 1); continue }
        if (t[j] === '`') { j = backtick(t, j, sink, depth); continue }
        j++
      }
      i = j + 1; continue
    }
    if (c === '\\') { i += 2; continue }
    if (c === '`') { i = backtick(t, i, sink, depth); continue }
    if (c === '$' && t[i + 1] === '{') { const e = t.indexOf('}', i); i = e < 0 ? t.length : e + 1; continue }
    if (c === '$' && t[i + 1] === '(') { i = scanBash(t, i + 2, ')', sink, depth + 1); continue }
    if (c === '(') { i = scanBash(t, i + 1, ')', sink, depth + 1); continue }
    const tokenStart = i === pos || /[\s;|&(]/.test(t[i - 1])
    if (c === '{' && tokenStart && isSpace(t[i + 1] ?? ' ')) { i = scanBash(t, i + 1, '}', sink, depth + 1); continue }
    if (c === '#' && tokenStart) { while (i < t.length && !isNl(t[i])) i++; continue }
    if (c === ';' || isNl(c)) { cut(i, ';'); i += t[i + 1] === ';' ? 2 : 1; start = i; continue }
    if (c === '|') { const two = t[i + 1] === '|'; cut(i, two ? '||' : '|'); i += two || t[i + 1] === '&' ? 2 : 1; start = i; continue }
    if (c === '&') {
      if (t[i + 1] === '&') { cut(i, '&&'); i += 2; start = i; continue }
      if (t[i + 1] === '>' || /[<>]$/.test(t.slice(start, i))) { i++; continue } // &>file, 2>&1
      cut(i, '&'); start = ++i; continue
    }
    i++
  }
  cut(Math.min(i, t.length), ';')
  for (const s of segs) bashSegment(s.text, sink, depth, s.pipeFrom !== null ? segs[s.pipeFrom]?.text : null)
  return i < t.length ? i + 1 : t.length
}

function backtick(t, i, sink, depth) {
  let j = i + 1
  while (j < t.length && t[j] !== '`') j += t[j] === '\\' ? 2 : 1
  scanBash(t.slice(i + 1, j), 0, null, sink, depth + 1)
  return j + 1
}

// Strips what bash runs "around" a command (if/then/while …, VAR=value, sudo/env/nohup …) so the command itself is
// checked too.
function bashSegment(raw, sink, depth, up) {
  let s = raw.trim()
  for (let guard = 0; s && guard < 8; guard++) {
    const ws = words(s, 'bash')
    if (!ws.length) return
    const w0 = ws[0].value
    if (BASH_KEYWORDS_SKIP.has(w0) && !ws[0].quoted) return
    if (BASH_KEYWORDS_PREFIX.has(w0) && !ws[0].quoted) { s = s.slice(ws[0].end).trim(); continue }
    if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(ws[0].raw)) { // VAR=value command …
      if (ws.length === 1) return
      s = s.slice(ws[1].start).trim(); continue
    }
    addSub(sink, s, 'bash')
    nested(s, 'bash', sink, depth, up)
    if (BASH_WRAPPERS.has(w0.split('/').pop())) { // sudo rm -rf x → also "rm -rf x"
      let k = 1
      while (k < ws.length && ws[k].value.startsWith('-')) k++
      if (k >= ws.length) return
      s = s.slice(ws[k].start).trim(); continue
    }
    return
  }
}

// ---------- words (per dialect), used to read command names and arguments ----------

/** Split one command into words: {raw, value (unquoted), quoted (whole word was one string), start, end}. */
function words(s, dialect, limit = Infinity) {
  const out = []
  let i = 0
  while (i < s.length && out.length < limit) {
    while (i < s.length && (isSpace(s[i]) || isNl(s[i]))) i++
    if (i >= s.length) break
    const start = i; let value = ''; let quotedParts = 0; let bareParts = 0; let d = 0
    while (i < s.length && (d > 0 || !(isSpace(s[i]) || isNl(s[i])))) {
      const c = s[i]
      if (dialect === 'pwsh') {
        if (SQ.includes(c)) { const e = skipSingle(s, i); value += s.slice(i + 1, e - 1).replace(/(['\u2018-\u201B])['\u2018-\u201B]/g, '$1'); i = e; quotedParts++; continue }
        if (DQ.includes(c)) { const e = skipDouble(s, i, newSink(), 0, false); value += s.slice(i + 1, e - 1).replace(/`(.)/g, '$1').replace(/""/g, '"'); i = e; quotedParts++; continue }
        if (c === '`') { value += s[i + 1] ?? ''; i += 2; bareParts++; continue }
        if ('({['.includes(c)) d++
        else if (')}]'.includes(c) && d > 0) d--
      } else if (dialect === 'cmd') {
        if (c === '"') { const e = s.indexOf('"', i + 1); const end = e < 0 ? s.length : e; value += s.slice(i + 1, end); i = end + 1; quotedParts++; continue }
        if (c === '^') { value += s[i + 1] ?? ''; i += 2; bareParts++; continue }
      } else {
        if (c === "'") { const e = s.indexOf("'", i + 1); const end = e < 0 ? s.length : e; value += s.slice(i + 1, end); i = end + 1; quotedParts++; continue }
        if (c === '"') { let j = i + 1; let v = ''; while (j < s.length && s[j] !== '"') { if (s[j] === '\\' && '"\\$`'.includes(s[j + 1])) { v += s[j + 1]; j += 2; continue } v += s[j++] } value += v; i = j + 1; quotedParts++; continue }
        if (c === '\\') { value += s[i + 1] ?? ''; i += 2; bareParts++; continue }
        if ('({'.includes(c) && i > start && s[i - 1] === '$') d++
        else if (')}'.includes(c) && d > 0) d--
      }
      value += c; bareParts++; i++
    }
    out.push({ raw: s.slice(start, i), value, quoted: quotedParts === 1 && bareParts === 0, start, end: i })
  }
  return out
}

// Contents of every string literal anywhere in a text (+ all of them concatenated, for 'Remove-' + 'Item x'):
// the code handed to Invoke-Expression, [ScriptBlock]::Create or a shell reading its standard input.
function stringLiterals(s) {
  const lits = []
  for (let i = 0; i < s.length; i++) {
    if (SQ.includes(s[i])) { const e = skipSingle(s, i); lits.push(s.slice(i + 1, e - 1).replace(/(['\u2018-\u201B])['\u2018-\u201B]/g, '$1')); i = e - 1 } else if (DQ.includes(s[i])) { const e = skipDouble(s, i, newSink(), 0, false); lits.push(s.slice(i + 1, e - 1).replace(/`(.)/g, '$1').replace(/""/g, '"')); i = e - 1 }
  }
  if (lits.length > 1) lits.push(lits.join(''))
  return lits.filter(x => x.trim())
}

function scanLiterals(s, sink, depth, dialect = 'pwsh') {
  for (const lit of stringLiterals(s)) addSource(sink, lit, dialect, depth + 1)
}

// What a shell reads from its standard input: string literals or `echo …` text of the previous pipeline element.
function stdinCode(up, dialect, sink, depth) {
  if (!up) return
  const lits = stringLiterals(up)
  for (const l of lits) addSource(sink, l, dialect, depth + 1)
  const m = /^\s*(?:echo|write-output|write-host|printf|type|cat)\s+([\s\S]*)$/i.exec(up)
  if (m && !lits.length) addSource(sink, m[1], dialect, depth + 1)
}

// ---------- nested shells ----------

const INTERPRETERS = new Set(['powershell', 'pwsh', 'powershell_ise', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'busybox', 'wsl', 'start-process', 'saps', 'start', 'invoke-expression', 'iex'])
const exeName = v => String(v ?? '').replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.(exe|com)$/, '')
const prefixOf = (p, full, min = 1) => p.length >= min && full.startsWith(p)
const PS_VALUE_PARAMS = ['executionpolicy', 'windowstyle', 'inputformat', 'outputformat', 'configurationname', 'psconsolefile', 'version', 'workingdirectory', 'settingsfile', 'custompipename', 'encodedarguments']
const PS_VALUE_ALIASES = new Set(['ep', 'ex', 'w', 'if', 'of', 'o', 'v', 'wd', 'ea'])

function resolveVar(sink, w) {
  const m = !w.quoted && /^\$(\{[^}]*\}|[\w:]+)$/.exec(w.raw)
  return m && sink.vars.has(m[1].toLowerCase()) ? sink.vars.get(m[1].toLowerCase()) : null
}

/**
 * A segment that starts another interpreter — powershell/pwsh -Command / -EncodedCommand, cmd /c, bash/sh -c, wsl,
 * Start-Process / start, Invoke-Expression, & / . — has its inner code scanned too (recursively).
 */
function nested(seg0, dialect, sink, depth, up) {
  if (depth >= MAX_DEPTH) { sink.complex = true; return }
  const op = dialect === 'pwsh' ? callOperator(seg0) : 0 // & 'C:\…\cmd.exe' /c … → the operand is the command
  const seg = seg0.slice(op)
  const first = words(seg, dialect, 1)[0]
  if (!first) return
  let name = exeName(resolveVar(sink, first) ?? first.value)
  if (/^(?:%comspec%|\$env:comspec|\$\{env:comspec\})$/i.test(first.value)) name = 'cmd'
  if (op) { // & (Get-Command Format-Volume) -DriveLetter D → Format-Volume -DriveLetter D
    const gcm = /^\(\s*(?:get-command|gcm)\s+(?:-name\s+)?['"]?([^\s'")]+)['"]?\s*\)$/i.exec(first.raw)
    if (gcm) { addSource(sink, gcm[1] + seg.slice(first.end), 'pwsh', depth + 1); return }
  }
  if (!INTERPRETERS.has(name) && !(op && first.raw.startsWith('$'))) return
  const ws = words(seg, dialect)
  const w = ws[0]
  const rest = ws.slice(1)
  const restRaw = i => seg.slice(ws[i].start)
  switch (name) {
    case 'powershell': case 'pwsh': case 'powershell_ise':
      return psCli(ws, 1, sink, depth, up)
    case 'cmd':
      return cmdCli(seg, ws, 1, sink, depth, up, dialect)
    case 'bash': case 'sh': case 'zsh': case 'dash': case 'ksh': case 'fish': case 'busybox': {
      let j = 1
      if (name === 'busybox' && ws[j] && /^(?:ba)?sh$/.test(exeName(ws[j].value))) j++
      for (; j < ws.length; j++) {
        const v = ws[j].value
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(v)) { if (ws[j + 1]) addSource(sink, ws[j + 1].value, 'bash', depth + 1); return }
        if (v === '-o' || v === '+o') { j++; continue }
        if (!v.startsWith('-') && !v.startsWith('+')) return // a script file
      }
      return stdinCode(up, 'bash', sink, depth)
    }
    case 'wsl': {
      for (let j = 1; j < ws.length; j++) {
        const v = ws[j].value
        if (v === '-e' || v === '--exec') { addSource(sink, ws.slice(j + 1).map(x => x.value).join(' '), 'bash', depth + 1); return }
        if (v === '--') { if (ws[j + 1]) addSource(sink, restRaw(j + 1), 'bash', depth + 1); return }
        if (['-d', '--distribution', '-u', '--user', '--cd', '--shell-type', '--distribution-id'].includes(v)) { j++; continue }
        if (v.startsWith('-')) return // wsl's own operations (--unregister …): matched by the rules as text
        addSource(sink, restRaw(j), 'bash', depth + 1); return
      }
      return stdinCode(up, 'bash', sink, depth)
    }
    case 'start-process': case 'saps': case 'start':
      if (dialect === 'cmd' || (name === 'start' && dialect !== 'pwsh')) return cmdStart(seg, ws, 1, sink, depth)
      return startProcess(ws, 1, sink, depth)
    case 'invoke-expression': case 'iex': {
      let found = false
      for (const x of rest) {
        const v = resolveVar(sink, x) ?? (x.quoted ? x.value : null)
        if (v !== null) { addSource(sink, v, 'pwsh', depth + 1); found = true }
      }
      if (rest.some(x => /\(/.test(x.raw))) { scanLiterals(seg, sink, depth); found = true }
      if (!found && !rest.length) stdinCode(up, 'pwsh', sink, depth)
      return
    }
    default:
      if (op) { // & $code args, with $code = '…' earlier in the command
        const v = resolveVar(sink, w)
        if (v !== null) addSource(sink, [v, ...rest.map(x => x.raw)].join(' '), 'pwsh', depth + 1)
      }
  }
}

function decodeEncoded(b64) {
  const s = String(b64 ?? '').replace(/\s+/g, '')
  if (!s || s.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return null
  const buf = Buffer.from(s, 'base64')
  if (!buf.length || buf.length % 2) return null
  const text = buf.toString('utf16le')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/.test(text)) return null
  return text
}

// powershell.exe / pwsh command line: -Command (all remaining arguments are the code), -EncodedCommand (UTF-16LE
// base64), -File (a script: cannot be inspected), positional text (PowerShell 5.1 treats it as -Command).
function psCli(ws, from, sink, depth, up) {
  for (let i = from; i < ws.length; i++) {
    const w = ws[i]
    const m = !w.quoted && /^(?:--|[-/\u2013\u2014\u2015])([A-Za-z_]+)(?::(.*))?$/s.exec(w.value)
    if (!m) { addSource(sink, ws.slice(i).map(x => resolveVar(sink, x) ?? x.value).join(' '), 'pwsh', depth + 1); return }
    const p = m[1].toLowerCase()
    if (prefixOf(p, 'command') || p === 'cwa' || prefixOf(p, 'commandwithargs', 8)) {
      const rest = ws.slice(i + 1)
      if (m[2]) rest.unshift({ raw: m[2], value: m[2], quoted: false })
      if (!rest.length || (rest.length === 1 && rest[0].value === '-')) return stdinCode(up, 'pwsh', sink, depth)
      const code = rest.map(x => resolveVar(sink, x) ?? (x.raw.startsWith('{') && x.raw.endsWith('}') ? x.raw.slice(1, -1) : x.value)).join(' ')
      addSource(sink, code, 'pwsh', depth + 1)
      return
    }
    if (p === 'ec' || (prefixOf(p, 'encodedcommand') && !p.startsWith('ex'))) {
      const arg = m[2] != null ? { raw: m[2], value: m[2], quoted: false } : ws[i + 1]
      const code = decodeEncoded(arg ? resolveVar(sink, arg) ?? arg.value : '')
      if (code === null) sink.undecodable = true
      else addSource(sink, code, 'pwsh', depth + 1)
      return
    }
    if (prefixOf(p, 'file')) return
    if (PS_VALUE_ALIASES.has(p) || PS_VALUE_PARAMS.some(f => prefixOf(p, f, 2))) { if (m[2] == null) i++; continue }
    // a switch (-NoProfile, -NonInteractive, -NoLogo, -Sta …)
  }
  stdinCode(up, 'pwsh', sink, depth)
}

// cmd.exe [/s /q /d /e:on /v:on …] /c|/k|/r <command line>
function cmdCli(seg, ws, from, sink, depth, up, dialect) {
  for (let i = from; i < ws.length; i++) {
    const v = ws[i].value
    const m = /^\/([ckr])(.*)$/is.exec(v)
    if (m) {
      // The rest of the line as cmd receives it (cmd strips one pair of outer quotes). Called from PowerShell, the
      // arguments are PowerShell words first ('rd /s /q x' arrives as rd /s /q x): check that spelling too.
      let body = seg.slice(ws[i].start + 2).trim()
      if (/^".*"$/s.test(body)) body = body.slice(1, -1)
      addSource(sink, body, 'cmd', depth + 1)
      if (dialect === 'pwsh') addSource(sink, [m[2], ...ws.slice(i + 1).map(x => resolveVar(sink, x) ?? x.value)].filter(Boolean).join(' '), 'cmd', depth + 1)
      return
    }
    if (v === '--%' || /^\/[a-z](?::.*)?$/i.test(v)) continue
    break
  }
  stdinCode(up, 'cmd', sink, depth)
}

// cmd: start ["title"] [/d dir] [/b /min /wait …] <command>
function cmdStart(seg, ws, from, sink, depth) {
  let i = from
  if (ws[i]?.quoted) i++
  while (i < ws.length && /^\/[a-z]+$/i.test(ws[i].value)) { if (/^\/(d|affinity|node)$/i.test(ws[i].value)) i++; i++ }
  if (i >= ws.length) return
  const text = seg.slice(ws[i].start)
  addSub(sink, text, 'cmd')
  nested(text, 'cmd', sink, depth + 1, null)
}

const START_SWITCHES = ['wait', 'nonewwindow', 'passthru', 'usenewenvironment', 'loaduserprofile', 'whatif', 'confirm']

// Start-Process [-FilePath] x [-ArgumentList] a,b … → "x a b" is checked like a command line of its own.
function startProcess(ws, from, sink, depth) {
  let file = null; const args = []; const pos = []
  for (let i = from; i < ws.length; i++) {
    const w = ws[i]
    const m = !w.quoted && /^-([A-Za-z]+)(?::(.*))?$/s.exec(w.value)
    if (!m) { pos.push(w); continue }
    const p = m[1].toLowerCase()
    if (START_SWITCHES.some(f => prefixOf(p, f, 2))) continue
    const val = m[2] != null ? { raw: m[2], value: m[2], quoted: false } : ws[++i] // -Verb RunAs, -WindowStyle …
    if (!val) break
    if (prefixOf(p, 'filepath') || p === 'path' || p === 'pspath' || p === 'lp') file = val
    else if (prefixOf(p, 'argumentlist') || p === 'args') args.push(val)
  }
  if (!file) file = pos.shift() ?? null
  if (!args.length && pos.length) args.push(...pos)
  if (!file) return
  const list = args.flatMap(a => (a.quoted ? [a.value] : splitCommas(a.raw)))
  const text = [file.value, ...list].join(' ').trim()
  addSub(sink, text, 'pwsh')
  nested(text, 'pwsh', sink, depth + 1, null)
}

function splitCommas(raw) {
  const out = []
  for (const part of raw.replace(/^@?\(|\)$/g, '').split(/,(?=(?:[^'"]*['"][^'"]*['"])*[^'"]*$)/)) {
    const ws = words(part.trim(), 'pwsh')
    if (ws.length) out.push(ws.map(x => x.value).join(' '))
  }
  return out
}

/**
 * Split a shell command into the sub-commands the danger list is evaluated on (the whole text is evaluated as well,
 * see decideShell). Aliases are not expanded.
 * @param command - the command text.
 * @param opts.dialect - 'pwsh' (default) | 'cmd' | 'bash'.
 * @returns sub-command texts (whitespace collapsed, original case), nested bodies included.
 */
export function splitCommand(command, { dialect = 'pwsh' } = {}) {
  const whole = normText(command)
  return scan(command, dialect).texts.filter(t => normText(t) !== whole)
}

function scan(command, dialect) {
  const sink = newSink()
  addSource(sink, String(command ?? ''), dialect, 0)
  return sink
}

// ───────────────────────────── decisions ─────────────────────────────

/**
 * Decide a shell command: protected names/dirs → deny; else the danger list over the whole text(s) and every
 * sub-command (any deny → deny, else any ask → ask, else allow). Per text the last matching rule wins; a sub-command
 * that matches no rule gets defaultAction, a whole text that matches no rule contributes nothing. A command in which
 * the splitter finds no sub-command at all (a bare expression such as `$x.Delete()`) is its own sub-command.
 * @returns {action, kind, pattern?, reason?, displayReason?}
 */
export function decideShell(policy, command, { dialect = 'pwsh', workdir, cwd } = {}) {
  const s = scan(command, dialect)
  for (const src of s.sources) if (textTouchesProtected(policy.protect, src.text)) return denyProtected()
  if (typeof workdir === 'string' && workdir.trim() && (mentions(policy.protect, workdir) || locate(policy.protect, workdir, cwd).inside)) return denyProtected()
  let ask = null
  const anySub = s.isSub.some(Boolean)
  for (let n = 0; n < s.texts.length; n++) {
    const t = s.texts[n]
    const r = lastMatch(policy, s.norms[n])
    const action = r ? r.action : s.isSub[n] || (!anySub && n === 0) ? policy.defaultAction : 'allow'
    if (action === 'deny') return { action: 'deny', kind: 'danger', pattern: r.pattern, text: t, reason: MSG.danger(r.pattern) }
    if (action === 'ask' && (!ask || (!ask.rule && r))) ask = { rule: r, text: t }
  }
  if (ask?.rule) return { action: 'ask', kind: 'danger', pattern: ask.rule.pattern, text: ask.text, ...ASK.rule(ask.rule.pattern) }
  if (s.undecodable) return { action: 'ask', kind: 'undecodable', ...ASK.undecodable }
  if (s.complex) return { action: 'ask', kind: 'complex', ...ASK.complex }
  if (ask) return { action: 'ask', kind: 'default', text: ask.text, ...ASK.default }
  return ALLOW
}

/** Decide one tool execution ({name, arguments}) — the single entry point both hooks use. */
export function decide(policy, exec, { cwd } = {}) {
  const tool = exec?.name
  const a = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
  if (SHELL_TOOLS.has(tool)) return decideShell(policy, a.command, { dialect: tool === 'bash' ? 'bash' : 'pwsh', workdir: a.workdir, cwd })
  if (FILE_TOOLS[tool] || tool === 'apply_patch' || SEARCH_TOOLS.has(tool)) return decidePath(policy, tool, a, { cwd })
  if (CODE_TOOLS[tool] && textTouchesProtected(policy.protect, a[CODE_TOOLS[tool]])) return denyProtected()
  return ALLOW
}

// ───────────────────────────── Cordis wiring ─────────────────────────────

// The session's working folder: DSH's working-directory service when reachable (ctx.get avoids the inject check),
// else the folder the session was created in.
function sessionCwd(ctx, exec) {
  try {
    const session = exec?.agent?.session
    if (!session) return undefined
    try {
      const dir = ctx.get?.('workingDirectory')?.get?.(session)
      if (typeof dir === 'string' && dir) return dir
    } catch { /* service not reachable from here */ }
    const h = session.header?.cwd
    return typeof h === 'string' && h ? h : undefined
  } catch {
    return undefined
  }
}

export function apply(ctx, config = {}) {
  const policy = compile(config)
  let log = null
  try { log = ctx.logger?.('aftersale-guard') ?? null } catch { log = null }
  const note = (d, tool) => { try { log?.info?.(`${d.action} ${tool} (${d.kind}${d.pattern ? `: ${d.pattern}` : ''})`) } catch { /* ignore */ } }
  // A bug or an absurd input must not let a call through: fail closed with a readable reason.
  const safeDecide = (exec) => {
    try {
      return decide(policy, exec, { cwd: sessionCwd(ctx, exec) })
    } catch (e) {
      try { log?.warn?.(`check failed for ${exec?.name}: ${e?.message ?? e}`) } catch { /* ignore */ }
      return { action: 'deny', kind: 'error', reason: 'Blocked by AfterSale policy (the call could not be checked). Tell the staff.' }
    }
  }

  // Deny: evaluated after every pre-execute listener and after approval; it can only deny.
  ctx.tools.guard((exec) => {
    const d = safeDecide(exec)
    if (d.action !== 'deny') return undefined
    note(d, exec.name)
    return { reason: d.reason }
  })

  // Ask (and an early deny, so no approval card is shown for a call the guard would block anyway).
  ctx.on('tools/pre-execute', async (exec, next) => {
    const d = safeDecide(exec)
    if (d.action === 'deny') { note(d, exec.name); return { kind: 'deny', reason: d.reason } }
    if (d.action !== 'ask') return next()
    const later = await next() // other policies still get their say: their deny / cancel wins over our ask
    if (later?.kind === 'deny' || later?.kind === 'cancel') return later
    note(d, exec.name)
    return { kind: 'ask', reason: d.reason, displayReason: d.displayReason }
  }, { prepend: true })

  try { log?.info?.(`${policy.rules.length} rules, default ${policy.defaultAction}, ${policy.protect.names.length} protected names, ${policy.protect.dirs.length} protected dirs`) } catch { /* ignore */ }
}
