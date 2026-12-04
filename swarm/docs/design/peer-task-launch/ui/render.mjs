/** Render only the local static design; never launches Orca or its services.
 * Run from the repository root with a prepared orca/node_modules tree:
 * ORCA_BACKGROUND_LAUNCH=1 node swarm/docs/design/peer-task-launch/ui/render.mjs
 * Outputs four public, fictional design images beside index.html.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

if (process.env.ORCA_BACKGROUND_LAUNCH !== '1') {
  throw new Error('Requires ORCA_BACKGROUND_LAUNCH=1; the script starts its own isolated Xvfb.')
}

// Reuse prepared dependencies. Do not install browsers or modify orca/.
const require = createRequire(new URL('../../../../../orca/package.json', import.meta.url))
const { _electron } = require('playwright')
const executablePath = require('electron')
const assetDir = fileURLToPath(new URL('.', import.meta.url))
const tempDir = mkdtempSync(path.join(tmpdir(), 'peer-launch-design-'))
const hostFile = path.join(tempDir, 'host.cjs')
writeFileSync(hostFile, `
const { app, BrowserWindow, session } = require('electron')
app.setPath('userData', ${JSON.stringify(path.join(tempDir, 'user-data'))})
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.disableHardwareAcceleration()
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !details.url.startsWith('file:') && details.url !== 'about:blank' })
  })
  const window = new BrowserWindow({
    width: 1080, height: 2400, useContentSize: true,
    show: false, focusable: false, skipTaskbar: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: true, sandbox: true,
      backgroundThrottling: false, offscreen: true
    }
  })
  window.loadURL('about:blank')
})
`)

const screens = {
  create: '让多个 Peer 探索同一个任务',
  review: '确认这次 Peer 启动',
  settings: 'Orchestration',
  blocked: '还缺一份匹配的任务授权'
}
const errors = []
let application
let displayServer
let checks = 0
try {
  // -displayfd chooses a free display without xauth or modifying the user's display.
  displayServer = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1200x2600x24', '-nolisten', 'tcp'], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe']
  })
  const display = await new Promise((resolve, reject) => {
    let output = ''
    let diagnostic = ''
    const timer = setTimeout(() => reject(new Error('Xvfb startup timed out')), 15_000)
    const fail = error => { clearTimeout(timer); reject(error) }
    displayServer.once('error', fail)
    displayServer.once('exit', code => fail(new Error(`Xvfb exited ${code}: ${diagnostic}`)))
    displayServer.stderr.on('data', chunk => { diagnostic += chunk })
    displayServer.stdio[3].on('data', chunk => {
      output += chunk
      if (/^\d+\n$/.test(output)) {
        clearTimeout(timer)
        resolve(`:${output.trim()}`)
      }
    })
  })
  application = await _electron.launch({
    executablePath, args: [hostFile], env: { ...process.env, DISPLAY: display }, timeout: 30_000
  })
  const page = await application.firstWindow()
  page.setDefaultTimeout(15_000)
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (!request.url().startsWith('file:')) errors.push(`Unexpected request: ${request.url()}`)
  })
  const cdp = await page.context().newCDPSession(page)
  for (const colorScheme of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
    for (const width of [1080, 640, 390]) {
      await application.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0].setContentSize(size, 2400)
      }, width)
      for (const [screen, title] of Object.entries(screens)) {
        const url = new URL('./index.html', import.meta.url)
        url.searchParams.set('screen', screen)
        await page.goto(url.href)
        await page.evaluate(() => document.fonts.ready)
        assert.equal(await page.locator('.section:visible').count(), 1)
        assert.equal(await page.locator('.section:visible h1').innerText(), title)
        assert.match(await page.locator('.section:visible .badge').first().innerText(), /未实现.*示例数据/)
        const layout = await page.evaluate(() => {
          const board = document.querySelector('.section:not([hidden]) .artboard')
          const bounds = board.getBoundingClientRect()
          const overflow = [...board.querySelectorAll('*')].filter(element => {
            const rect = element.getBoundingClientRect()
            return rect.width && (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
          }).map(element => element.className || element.tagName)
          return {
            viewport: innerWidth,
            documentWidth: document.documentElement.scrollWidth,
            overflow,
            clip: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, scale: 1 }
          }
        })
        assert.equal(layout.viewport, width)
        assert.ok(layout.documentWidth <= width, `${screen}/${width}: document overflow`)
        assert.deepEqual(layout.overflow, [], `${screen}/${width}: elements outside artboard`)
        const windows = await application.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map(window => ({ visible: window.isVisible(), focused: window.isFocused() }))
        )
        assert.deepEqual(windows, [{ visible: false, focused: false }])
        if (colorScheme === 'light' && width === 1080) {
          let screenshotTimeout
          const shot = await Promise.race([
            cdp.send('Page.captureScreenshot', {
              format: 'png', captureBeyondViewport: true, clip: layout.clip
            }),
            new Promise((_, reject) => {
              screenshotTimeout = setTimeout(() => reject(new Error(`Screenshot timeout: ${screen}`)), 15_000)
            })
          ]).finally(() => clearTimeout(screenshotTimeout))
          writeFileSync(path.join(assetDir, `${screen}.png`), Buffer.from(shot.data, 'base64'))
          console.log(`Rendered ${screen}.png (${width} × ${Math.ceil(layout.clip.height)})`)
        }
        checks++
      }
    }
  }
  // The default document must also show every artboard without horizontal overflow.
  await page.goto(new URL('./index.html', import.meta.url).href)
  assert.equal(await page.locator('.section:visible').count(), 4)
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log(`STATIC DESIGN OK: ${checks} layouts (4 screens × 3 widths × 2 themes); canvas OK; no page errors or network requests.`)
  console.log('Hidden static renderer only. No production UI, RPC, Worker, grant or live acceptance was exercised.')
} finally {
  if (application) await application.close()
  if (displayServer && displayServer.exitCode === null && displayServer.pid) {
    const exited = once(displayServer, 'exit')
    displayServer.kill('SIGTERM')
    await exited
  }
  // Only the uniquely allocated temporary renderer profile is removed.
  rmSync(tempDir, { recursive: true, force: true })
}
