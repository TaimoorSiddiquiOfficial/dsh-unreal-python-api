const { spawn } = require('node:child_process')
function freeMB () {
  return new Promise((resolve) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory / 1024'], { windowsHide: true })
    let out = ''
    ps.stdout.on('data', (chunk) => { out += chunk })
    ps.on('close', () => resolve(Number(out.trim())))
  })
}
const started = Date.now()
const samples = []
const timer = setInterval(async () => {
  const scratch = (process.memoryUsage().rss || 0) / 1048576
  const free = await freeMB()
  const ed = await new Promise((resolve) => {
    const ps = spawn('powershell.exe', ['-NoProfile', '-Command', '@(Get-Process -Name UnrealEditor -ErrorAction SilentlyContinue) | ForEach-Object { "$($_.Id),$($_.WorkingSet64 / 1MB),$($_.PrivateMemorySize64 / 1MB)" }'], { windowsHide: true })
    let out = ''
    ps.stdout.on('data', (chunk) => { out += chunk })
    ps.on('close', () => {
      const rows = out.trim().split('\n').filter(Boolean).map((line) => line.split(','))
      resolve(rows.reduce((best, row) => (Number(row[1]) > best.ws ? { ws: Number(row[1]), priv: Number(row[2]), pid: Number(row[0]) } : best), { ws: 0, priv: 0, pid: 0 }))
    })
  })
  samples.push({ t: Math.round((Date.now() - started) / 1000), workingSetMB: Math.round(ed.ws), privateCommitMB: Math.round(ed.priv), pid: ed.pid, systemFreeMB: Math.round(free), samplerRssMB: Math.round(scratch) })
  if (samples.length % 12 === 0) process.stdout.write(`sample ${samples.length}: ws=${samples.at(-1).workingSetMB} pid=${samples.at(-1).pid}\n`)
  require('node:fs').writeFileSync(process.argv[2], JSON.stringify(samples, null, 1))
}, 5000)
setTimeout(() => { clearInterval(timer); process.exit(0) }, 1200000)
