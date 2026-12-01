import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'
import electronPath from 'electron'

const project = fileURLToPath(new URL('..', import.meta.url))
const exec = promisify(execFile)
const media = name => {
  const exe = name + (process.platform === 'win32' ? '.exe' : '')
  const bundled = path.join(project, 'media-bin', `${process.platform}-${process.arch}`, exe)
  return existsSync(bundled) ? bundled : exe
}
const ff = (args, encoding = 'utf8') => exec(media('ffmpeg'), ['-v', 'error', '-nostdin', '-y', ...args], {
  maxBuffer: 8 * 1024 * 1024, encoding, timeout: 90_000, windowsHide: true,
})
const nearby = (actual, expected, tolerance = 0.15) => assert.ok(Math.abs(actual - expected) < tolerance, `Expected ${actual} near ${expected}`)
const fixtures = {}
let scratch, runner, page, desktop, alternate
let pageErrors = []
let firstTest = true
const mounts = []

function button(name) { return page.getByRole('button', { name, exact: true }) }
async function dialogFiles(inputs, output) {
  await runner.evaluate(({ dialog }, config) => {
    globalThis.cutlineTestDialog = config
    dialog.showOpenDialog = async (_parent, options) => {
      globalThis.cutlineTestOpen = options
      return { canceled: !globalThis.cutlineTestDialog.inputs?.length, filePaths: globalThis.cutlineTestDialog.inputs ?? [] }
    }
    dialog.showSaveDialog = async (_parent, options) => {
      globalThis.cutlineTestSave = options
      const filePath = globalThis.cutlineTestDialog.output
      return { canceled: !filePath, filePath }
    }
  }, { inputs, output })
}
async function openCut(file) {
  await dialogFiles([file])
  await button('Open video').click()
  await page.getByRole('heading', { name: 'Cut range' }).waitFor()
}
async function openMerge(inputs) {
  await page.getByRole('tab', { name: 'Merge' }).click()
  await dialogFiles(inputs)
  await button('Add videos').click()
  await page.getByRole('heading', { name: 'Clip order' }).waitFor()
}
async function setPoint(label, value) {
  const input = page.getByRole('spinbutton', { name: `${label} time in seconds` })
  await input.fill(String(value))
  await input.press('Enter')
}
async function save(output) {
  await dialogFiles([], output)
  await button('Export MP4').click()
  await page.getByText(`Saved ${path.basename(output)}`, { exact: true }).waitFor({ timeout: 55_000 })
  await noPart(path.dirname(output))
  return output
}
async function noPart(folder) {
  assert.deepEqual((await readdir(folder)).filter(name => name.startsWith('.cutline-')), [])
}
async function probe(file) {
  const { stdout } = await exec(media('ffprobe'), [
    '-v', 'error', '-show_streams', '-show_format', '-show_data_hash', 'sha256', '-of', 'json', file,
  ], { timeout: 45_000, windowsHide: true })
  return JSON.parse(stdout)
}
async function decoded(file) {
  await ff(['-xerror', '-i', file, '-f', 'null', '-'])
  return probe(file)
}
async function color(file, seconds, expected) {
  const { stdout } = await ff([
    '-ss', String(seconds), '-i', file, '-vf', 'crop=4:4,scale=1:1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
  ], 'buffer')
  assert.equal(stdout.length, 3)
  assert.ok(stdout[expected] > 85 && [...stdout].every((n, index) => index === expected || n < 75), `Unexpected RGB ${[...stdout]} at ${seconds}s`)
}
async function peak(file, seconds) {
  const { stdout } = await ff(['-ss', String(seconds), '-i', file, '-t', '0.15', '-vn', '-c:a', 'pcm_s16le', '-f', 'wav', 'pipe:1'], 'buffer')
  const start = stdout.indexOf('data') + 8
  assert.ok(start >= 8 && stdout.length > start)
  let max = 0
  for (let index = start; index + 1 < stdout.length; index += 2) max = Math.max(max, Math.abs(stdout.readInt16LE(index)))
  return max
}

async function makeMp4(name, shade) {
  const output = path.join(scratch, name)
  await ff([
    '-f', 'lavfi', '-i', `color=c=${shade}:s=320x180:r=30:d=1`,
    '-f', 'lavfi', '-i', 'sine=f=720:r=48000:d=1', '-c:v', 'libx264', '-threads', '2',
    '-g', '30', '-sc_threshold', '0', '-c:a', 'aac', '-movflags', '+faststart', output,
  ])
  return output
}

async function mountImage(kind, label) {
  const image = path.join(scratch, `${label}.dmg`)
  const mount = path.join(scratch, label)
  await mkdir(mount)
  await exec('/usr/bin/hdiutil', ['create', '-size', '112m', '-fs', kind, '-volname', label, image])
  await exec('/usr/bin/hdiutil', ['attach', '-nobrowse', '-mountpoint', mount, image])
  mounts.push(mount)
  return mount
}

before(async () => {
  scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'cutline-e2e-')))
  desktop = path.join(scratch, 'Test Desktop')
  alternate = path.join(scratch, 'Different folder')
  const profile = path.join(scratch, 'Profile')
  await Promise.all([mkdir(desktop), mkdir(alternate), mkdir(profile)])
  ;[fixtures.red, fixtures.green, fixtures.blue] = await Promise.all([
    makeMp4("O'Brien 蓝.mp4", 'red'), makeMp4('Green.mp4', 'lime'), makeMp4('Blue.mp4', 'blue'),
  ])
  fixtures.pattern = path.join(scratch, 'Three colours.mp4')
  const inputList = path.join(scratch, 'fixture-list.ffconcat')
  await writeFile(inputList, ['ffconcat version 1.0', ...[fixtures.red, fixtures.green, fixtures.blue].map(
    file => `file '${file.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`,
  ), ''].join('\n'))
  await ff(['-f', 'concat', '-safe', '0', '-i', inputList, '-c', 'copy', fixtures.pattern])
  fixtures.silent = path.join(scratch, 'Silent blue 24fps.mkv')
  fixtures.heavy = path.join(scratch, 'Cancel test.mp4')
  fixtures.hdr = path.join(scratch, 'HDR.mp4')
  await Promise.all([
    ff(['-f', 'lavfi', '-i', 'color=c=blue:s=160x120:r=24:d=1.5', '-c:v', 'ffv1', '-threads', '2', fixtures.silent]),
    ff(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=8', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '4', fixtures.heavy]),
    ff(['-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=30:d=1', '-vf', 'format=yuv420p10le,setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc',
      '-c:v', 'libx264', '-threads', '2', '-x264-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc', fixtures.hdr]),
  ])
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  runner = await electron.launch({ executablePath: electronPath, args: [`--user-data-dir=${profile}`, project], env, timeout: 30_000 })
  page = await runner.firstWindow()
  await runner.evaluate(({ app }, dir) => app.setPath('desktop', dir), desktop)
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error' && /Content Security Policy/.test(message.text())) pageErrors.push(message.text())
  })
  page.setDefaultTimeout(10_000)
}, { timeout: 100_000 })

beforeEach(async () => {
  if (firstTest) firstTest = false
  else await page.reload({ waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { name: 'Cut a video' }).waitFor()
  pageErrors = []
})

after(async () => {
  if (runner) await runner.close()
  for (const mount of mounts) await exec('/usr/bin/hdiutil', ['detach', mount, '-force']).catch(() => {})
  if (scratch) await rm(scratch, { recursive: true, force: true })
})

test('opens a video, previews the selected range, and saves a frame-accurate MP4 to Desktop', { timeout: 65_000 }, async () => {
  assert.equal(await button('Export MP4').isDisabled(), true)
  await openCut(fixtures.pattern)
  const options = await runner.evaluate(() => globalThis.cutlineTestOpen)
  assert.deepEqual(options.properties, ['openFile'])
  await button('Play').waitFor()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  await setPoint('Start', 1.10)
  await setPoint('End', 2.84)
  await button('Precise').click()
  await button('Play selected range').click()
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 1.14)
  await button('Pause').click()
  if (process.env.CUTLINE_SCREENSHOTS) {
    await page.screenshot({ path: path.join(project, '.toolchain', 'cut-qa.png') })
  }
  const output = await save(path.join(desktop, 'Precise cut.mp4'))
  const optionsAfter = await runner.evaluate(() => globalThis.cutlineTestSave)
  assert.equal(path.dirname(optionsAfter.defaultPath), desktop)
  assert.equal(optionsAfter.filters[0].extensions[0], 'mp4')
  const result = await decoded(output)
  nearby(Number(result.format.duration), 1.74, 0.07)
  await color(output, 0.10, 1)
  await color(output, 1.30, 2)
  assert.ok(await peak(output, 0.3) > 100)
  assert.deepEqual(pageErrors, [])
})

test('fast MP4 cut copies the original encoding at a keyframe', { timeout: 65_000 }, async () => {
  await openCut(fixtures.pattern)
  await setPoint('Start', 1)
  await setPoint('End', 2)
  assert.equal(await button('Fast').getAttribute('aria-pressed'), 'true')
  const output = await save(path.join(alternate, 'Fast cut.mp4'))
  const report = await decoded(output)
  nearby(Number(report.format.duration), 1, 0.2)
  await color(output, 0.23, 1)
  const source = await probe(fixtures.pattern)
  assert.equal(report.streams[0].extradata_hash, source.streams[0].extradata_hash)
})

test('removes the middle range and exports both kept ends with audio', { timeout: 65_000 }, async () => {
  await openCut(fixtures.pattern)
  await setPoint('Start', 1)
  await setPoint('End', 2)
  await button('Remove range').click()
  assert.equal(await button('Fast').isDisabled(), true)
  const output = await save(path.join(alternate, 'Middle removed.mp4'))
  const report = await decoded(output)
  nearby(Number(report.format.duration), 2)
  await color(output, 0.25, 0)
  await color(output, 1.5, 2)
  assert.ok(await peak(output, 1.40) > 100)
})

test('merges matching clips losslessly in drag order and remembers the last folder', { timeout: 65_000 }, async () => {
  await openMerge([fixtures.red, fixtures.green, fixtures.blue])
  await page.getByText('Fast merge', { exact: true }).waitFor()
  const items = page.locator('.queue-item')
  await items.nth(2).dragTo(items.nth(0))
  assert.deepEqual(await page.locator('.clip-select > span:first-child').allTextContents(),
    ['Blue.mp4', "O'Brien 蓝.mp4", 'Green.mp4'])
  await button('Move Green.mp4 up').click()
  const output = await save(path.join(alternate, 'Matching merge.mp4'))
  const options = await runner.evaluate(() => ({ save: globalThis.cutlineTestSave, open: globalThis.cutlineTestOpen }))
  assert.equal(options.save.defaultPath, path.join(alternate, 'merged-video.mp4'))
  assert.ok(options.open.properties.includes('multiSelections'))
  const report = await decoded(output)
  nearby(Number(report.format.duration), 3)
  assert.equal(report.streams[0].extradata_hash, (await probe(fixtures.blue)).streams[0].extradata_hash)
  await color(output, 0.4, 2)
  await color(output, 1.4, 1)
  await color(output, 2.4, 0)
})

test('previews an unsupported codec and normalizes mixed clips with silence', { timeout: 70_000 }, async () => {
  await openMerge([fixtures.red, fixtures.silent, fixtures.green])
  await button('Remove Green.mp4').click()
  await page.getByText('Re-encoding needed', { exact: true }).waitFor()
  await button('Preview Silent blue 24fps.mkv').click()
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return video?.src.endsWith('/preview') && video.readyState >= 2
  }, undefined, { timeout: 30_000 })
  if (process.env.CUTLINE_SCREENSHOTS) {
    await page.screenshot({ path: path.join(project, '.toolchain', 'merge-qa.png') })
  }
  const output = await save(path.join(alternate, 'Mixed merge.mp4'))
  const report = await decoded(output)
  nearby(Number(report.format.duration), 2.5)
  assert.equal(report.streams[0].width, 320)
  assert.equal(report.streams[0].height, 180)
  assert.equal(report.streams[0].r_frame_rate, '30/1')
  assert.equal(report.streams[1].sample_rate, '48000')
  assert.equal(report.streams[1].channels, 2)
  await color(output, 0.4, 0)
  await color(output, 1.7, 2)
  assert.ok(await peak(output, 0.4) > 100)
  assert.ok(await peak(output, 1.7) < 10)
  assert.deepEqual(pageErrors, [])
})

test('tone-maps an HDR source on a precise cut and exports standard SDR', { timeout: 65_000 }, async () => {
  assert.equal((await probe(fixtures.hdr)).streams[0].color_transfer, 'smpte2084')
  await openCut(fixtures.hdr)
  await button('Precise').click()
  const output = await save(path.join(alternate, 'HDR to SDR.mp4'))
  const report = await decoded(output)
  assert.equal(report.streams[0].color_transfer, 'bt709')
  assert.equal(report.streams[0].pix_fmt, 'yuv420p')
})

test('imports a real file from a drop event and reports unreadable input', { timeout: 35_000 }, async () => {
  const corrupt = path.join(scratch, 'Unreadable.mp4')
  await writeFile(corrupt, 'invalid MP4')
  await dialogFiles([corrupt])
  await button('Open video').click()
  await page.getByRole('alert').getByText(/could not be opened/).waitFor()
  const handle = await page.evaluateHandle(() => document.body.appendChild(Object.assign(document.createElement('input'), { type: 'file' })))
  await handle.asElement().setInputFiles(fixtures.red)
  await handle.evaluate(input => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(input.files[0])
    document.querySelector('.app').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }))
    input.remove()
  })
  await page.getByRole('heading', { name: 'Cut range' }).waitFor()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  await handle.dispose()
})

test('cancels safely and preserves an existing destination', { timeout: 40_000 }, async () => {
  await openCut(fixtures.heavy)
  await button('Precise').click()
  const output = path.join(alternate, 'Existing.mp4')
  await writeFile(output, 'keep existing file')
  await dialogFiles([], output)
  await button('Export MP4').click()
  await page.getByText('Encoding the cut', { exact: true }).waitFor()
  await button('Cancel').click()
  await page.getByText('Export cancelled.', { exact: true }).waitFor()
  assert.equal(await readFile(output, 'utf8'), 'keep existing file')
  await noPart(alternate)
})

test('blocks input overwrite and reports missing export destinations', { timeout: 35_000 }, async () => {
  await openCut(fixtures.green)
  const original = await readFile(fixtures.green)
  await dialogFiles([], fixtures.green)
  await button('Export MP4').click()
  await page.getByText(/one of the original videos/).waitFor()
  assert.deepEqual(await readFile(fixtures.green), original)
  await dialogFiles([], path.join(scratch, 'Unavailable', 'Lost.mp4'))
  await button('Export MP4').click()
  await page.getByText(/export folder is unavailable/).waitFor()
  await dialogFiles([])
  await button('Export MP4').click()
  await button('Export MP4').waitFor()
  assert.equal(await button('Export MP4').isEnabled(), true)
})

test('exports to mounted FAT32 and exFAT and stops an oversized FAT32 copy', {
  skip: process.platform !== 'darwin', timeout: 115_000,
}, async () => {
  const fat = await mountImage('MS-DOS FAT32', 'CUTLINEFAT')
  const exfat = await mountImage('ExFAT', 'CUTLINEEX')
  await openCut(fixtures.red)
  const fatOutput = await save(path.join(fat, 'FAT cut.mp4'))
  await page.getByText(/Eject the drive/).waitFor()
  await color(fatOutput, 0.35, 0)
  const exOutput = await save(path.join(exfat, 'ExFAT cut.mp4'))
  await color(exOutput, 0.35, 0)
  const padded = path.join(scratch, 'Large clip.mp4')
  await copyFile(fixtures.red, padded)
  await truncate(padded, 2_200_000_000)
  assert.equal((await stat(padded)).size, 2_200_000_000)
  await openMerge([padded, padded])
  await page.getByText('Fast merge', { exact: true }).waitFor()
  await dialogFiles([], path.join(fat, 'Too large.mp4'))
  await button('Export MP4').click()
  await page.getByText(/FAT32 drive cannot store a file over 4 GB/).waitFor()
  assert.equal(existsSync(path.join(fat, 'Too large.mp4')), false)
  await noPart(fat)
})

test('reports an ejected export volume and can retry in another folder', {
  skip: process.platform !== 'darwin', timeout: 45_000,
}, async () => {
  const drive = await mountImage('ExFAT', 'CUTLINEGONE')
  const nested = path.join(drive, 'Exports')
  await mkdir(nested)
  await openCut(fixtures.blue)
  await exec('/usr/bin/hdiutil', ['detach', drive])
  mounts.splice(mounts.indexOf(drive), 1)
  await dialogFiles([], path.join(nested, 'Gone.mp4'))
  await button('Export MP4').click()
  await page.getByText(/export folder is unavailable/).waitFor()
  const output = await save(path.join(alternate, 'Retry.mp4'))
  await color(output, 0.4, 2)
})
