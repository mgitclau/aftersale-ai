// Research helper: opens the DSH web UI in headless Chrome through the tunnel (like the controller's
// WebContentsView would), records every network request (to spot CDN / external calls), checks for a
// service worker, and saves screenshots at several widths. Optional: evaluate a JS file in the page.
//
//   node ui-probe.mjs <loginUrl> <outDir> [widths=1280,780,560,420] [evalFile.js]
//
// Needs Google Chrome; uses only Node built-ins (global WebSocket, Node >= 22).
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const [loginUrl, outDir, widthsArg, evalFile] = process.argv.slice(2)
const widths = (widthsArg || '1280,780,560,420').split(',').map(Number)
const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const profile = mkdtempSync(join(tmpdir(), 'dsh-ui-probe-'))
const port = 9333
const proc = spawn(chrome, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' })
const sleep = ms => new Promise(r => setTimeout(r, ms))
let targets
for (let i = 0; i < 50; i++) {
  try { targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); if (targets.length) break } catch {}
  await sleep(200)
}
const page = targets.find(t => t.type === 'page')
const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise(r => ws.addEventListener('open', r, { once: true }))
let id = 0
const pending = new Map()
const requests = []
const consoleLines = []
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  if (m.method === 'Network.requestWillBeSent') requests.push(`${m.params.request.method} ${m.params.request.url.replace(/token=[^&]+/, 'token=<redacted>')}`)
  if (m.method === 'Network.webSocketCreated') requests.push(`WS ${m.params.url}`)
  if (m.method === 'Runtime.consoleAPICalled') consoleLines.push(`${m.params.type}: ${m.params.args.map(a => a.value ?? a.description ?? '').join(' ')}`.slice(0, 300))
  if (m.method === 'Runtime.exceptionThrown') consoleLines.push(`exception: ${m.params.exceptionDetails.text} ${m.params.exceptionDetails.exception?.description ?? ''}`.slice(0, 300))
})
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
await send('Network.enable'); await send('Page.enable'); await send('Runtime.enable')
await send('Page.navigate', { url: loginUrl })
await sleep(9000)
const shot = async (name) => {
  const r = await send('Page.captureScreenshot', { format: 'png' })
  writeFileSync(join(outDir, name), Buffer.from(r.result.data, 'base64'))
}
for (const w of widths) {
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: false })
  await sleep(2500)
  await shot(`ui-${w}.png`)
}
const sw = await send('Runtime.evaluate', { expression: 'navigator.serviceWorker ? navigator.serviceWorker.getRegistrations().then(r => r.length) : -1', awaitPromise: true, returnByValue: true })
const info = await send('Runtime.evaluate', { expression: 'JSON.stringify({href: location.href, title: document.title, cookie: document.cookie, ls: Object.keys(localStorage)})', returnByValue: true })
let evalResult = null
if (evalFile) {
  const r = await send('Runtime.evaluate', { expression: readFileSync(evalFile, 'utf8'), awaitPromise: true, returnByValue: true })
  evalResult = r.result?.result?.value ?? r.result
  await sleep(1500)
  await shot('ui-after-eval.png')
}
const external = [...new Set(requests.filter(u => !/^(GET|POST|PUT|WS|HEAD|OPTIONS) (https?|wss?):\/\/127\.0\.0\.1/.test(u) && !/ data:| blob:/.test(u)))]
writeFileSync(join(outDir, 'probe.json'), JSON.stringify({ serviceWorkers: sw.result?.result?.value, page: info.result?.result?.value, external, requestCount: requests.length, requests, console: consoleLines, evalResult }, null, 2))
ws.close(); proc.kill(); await sleep(500); rmSync(profile, { recursive: true, force: true })
console.log(JSON.stringify({ serviceWorkers: sw.result?.result?.value, external, requestCount: requests.length, evalResult }, null, 2))
