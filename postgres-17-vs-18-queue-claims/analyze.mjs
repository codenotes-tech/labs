#!/usr/bin/env node
// Summarize results/<tag>/runs.csv from run.mjs: medians per variant, workload, and client
// count; ratios against a reference variant, paired by interleaved block; a Markdown
// report; and an SVG chart of claims per second by worker count.
//
//   node analyze.mjs arch                  # reference variant: pg17
//   node analyze.mjs pg18-settings --ref pg18
//   node analyze.mjs arch --chart pg17,pg18,pg17-amd64,pg18.3-amd64 --chart-file headline.svg --chart-title "..."
//     (an extra chart with only the listed variants; labels can be overridden with variant=Label)

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const tag = args[0] || 'arch'
const opt = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback)
const ref = opt('--ref', 'pg17')
const dir = join(HERE, 'results', tag)

const [header, ...lines] = readFileSync(join(dir, 'runs.csv'), 'utf8').trim().split('\n')
const cols = header.split(',')
const runs = lines.map((line) => {
  const row = Object.fromEntries(line.split(',').map((v, i) => [cols[i], v]))
  for (const k of Object.keys(row)) if (row[k] !== '' && !isNaN(Number(row[k]))) row[k] = Number(row[k])
  return row
})
const env = JSON.parse(readFileSync(join(dir, 'environment.json'), 'utf8'))

const variants = Object.keys(env.variants).filter((v) => runs.some((r) => r.variant === v))
const workloads = [...new Set(runs.map((r) => r.workload))]
const clientCounts = [...new Set(runs.map((r) => r.clients))].sort((a, b) => a - b)

const median = (xs) => {
  const s = xs.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (!s.length) return null
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}
const round = (x, d = 0) => (x == null ? null : Math.round(x * 10 ** d) / 10 ** d)
const fmt = (n) => (n == null ? '–' : Number(n).toLocaleString('en-US'))
const pct = (x) => (x == null ? '–' : `${x > 0 ? '+' : ''}${round(x, 0)}%`)

function label(v) {
  const e = env.variants[v]
  const version = e.server_version.split(' ')[0]
  const arch = e.arch_in_container === 'x86_64' ? 'amd64, emulated' : 'arm64, native'
  const extras = [
    e.initdb_args.includes('no-data-checksums') ? 'checksums off' : '',
    e.extra_settings !== '(none)' ? e.extra_settings.replace(/-c /g, '') : '',
    e.seccomp !== 'builtin' ? `seccomp ${e.seccomp}` : '',
  ].filter(Boolean)
  return `${version} (${arch}${extras.length ? `; ${extras.join(', ')}` : ''})`
}

const METRICS = [
  'claims_per_s', 'elapsed_s', 'p50_ms', 'p95_ms', 'p99_ms', 'buffers_per_claim', 'heap_hits_per_claim',
  'queue_idx_hits_per_claim', 'pkey_idx_hits_per_claim', 'idx_tup_read_per_claim', 'idx_tup_fetch_per_claim',
  'wal_records_per_claim', 'wal_fpi_per_1000_claims', 'wal_bytes_per_claim', 'avg_on_cpu', 'avg_lwlock_wait',
  'avg_lock_wait', 'avg_io_wait', 'autovacuum_runs', 'plan_before_buffers', 'plan_after_buffers', 'plan_after_ms',
  'vm_load1',
]

const summary = []
for (const v of variants)
  for (const w of workloads)
    for (const c of clientCounts) {
      const g = runs.filter((r) => r.variant === v && r.workload === w && r.clients === c)
      if (!g.length) continue
      const claims = g.map((r) => r.claims_per_s)
      // Paired ratio against the reference variant run in the same block (same clients, workload, rep).
      const paired = g.map((r) => {
        const base = runs.find((b) => b.variant === ref && b.workload === w && b.clients === c && b.rep === r.rep)
        return base ? (r.claims_per_s / base.claims_per_s - 1) * 100 : null
      })
      const dominant = {}
      for (const r of g) {
        const first = String(r.top_waits || '').split(';')[0].split('=')[0]
        if (first) dominant[first] = (dominant[first] || 0) + 1
      }
      const row = { variant: v, label: label(v), workload: w, clients: c, reps: g.length }
      for (const m of METRICS) row[m] = median(g.map((r) => r[m]))
      Object.assign(row, {
        claims_min: Math.min(...claims), claims_max: Math.max(...claims),
        spread_pct: round(((Math.max(...claims) - Math.min(...claims)) / median(claims)) * 100, 1),
        vs_ref_pct: v === ref ? 0 : round(median(paired), 1),
        vs_ref_min_pct: v === ref ? 0 : round(Math.min(...paired.filter((x) => x != null)), 1),
        vs_ref_max_pct: v === ref ? 0 : round(Math.max(...paired.filter((x) => x != null)), 1),
        dominant_wait: Object.entries(dominant).sort((a, b) => b[1] - a[1])[0]?.[0] ?? '',
        vm_load_max: Math.max(...g.map((r) => r.vm_load1)),
      })
      summary.push(row)
    }

const sCols = Object.keys(summary[0])
writeFileSync(join(dir, 'summary.csv'),
  [sCols.join(','), ...summary.map((s) => sCols.map((c) => (String(s[c]).includes(',') ? `"${s[c]}"` : s[c])).join(','))].join('\n') + '\n')

const get = (v, w, c) => summary.find((s) => s.variant === v && s.workload === w && s.clients === c)
const reps = Math.max(...summary.map((s) => s.reps))
let md = `# Results: ${tag}\n\nMedians of ${reps} runs per cell, ${fmt(runs[0].claims_target)} claims per run (equal churn), ` +
  `queue of ${fmt(runs[0].seed_rows)} jobs. Generated by \`node analyze.mjs ${args.join(' ')}\` from \`runs.csv\`.\n\n` +
  `"vs ${ref}" is the median of paired differences: each run against the ${ref} run from the same interleaved block.\n\n` +
  `## Variants\n\n| Variant | Image | Server |\n|---|---|---|\n`
for (const v of variants) md += `| ${v} | ${label(v)} | \`${env.variants[v].image.replace('postgres@', '')}\` |\n`

for (const w of workloads) {
  md += `\n## ${w}: claims per second\n\n| Variant | ${clientCounts.map((c) => `${c} workers`).join(' | ')} |\n|---|${clientCounts.map(() => '---:').join('|')}|\n`
  for (const v of variants) md += `| ${v} | ${clientCounts.map((c) => fmt(get(v, w, c)?.claims_per_s)).join(' | ')} |\n`
  md += `\n### Difference vs ${ref} (median of paired runs, range in brackets)\n\n| Variant | ${clientCounts.map((c) => `${c} workers`).join(' | ')} |\n|---|${clientCounts.map(() => '---:').join('|')}|\n`
  for (const v of variants.filter((x) => x !== ref))
    md += `| ${v} | ${clientCounts.map((c) => {
      const s = get(v, w, c)
      return s ? `${pct(s.vs_ref_pct)} [${pct(s.vs_ref_min_pct)}, ${pct(s.vs_ref_max_pct)}]` : '–'
    }).join(' | ')} |\n`
  md += `\n### Work per claim and waits\n\n| Variant | Workers | p95 ms | Buffers/claim (heap / queue idx / pkey) | Index entries read/claim | WAL bytes/claim | FPI per 1k claims | On CPU | LWLock waits | Dominant wait | One claim after churn (buffers, ms) |\n|---|---:|---:|---|---:|---:|---:|---:|---:|---|---|\n`
  for (const c of clientCounts)
    for (const v of variants) {
      const s = get(v, w, c)
      if (!s) continue
      md += `| ${v} | ${c} | ${s.p95_ms} | ${s.buffers_per_claim} (${s.heap_hits_per_claim} / ${s.queue_idx_hits_per_claim} / ${s.pkey_idx_hits_per_claim}) | ` +
        `${s.idx_tup_read_per_claim} | ${fmt(s.wal_bytes_per_claim)} | ${s.wal_fpi_per_1000_claims} | ${s.avg_on_cpu} | ${s.avg_lwlock_wait} | ` +
        `${s.dominant_wait || '–'} | ${s.plan_after_buffers}, ${s.plan_after_ms} |\n`
    }
}
const avRuns = runs.filter((r) => r.autovacuum_runs > 0).length
md += `\n## Autovacuum and host\n\nRuns in which autovacuum processed \`jobs\`: ${avRuns} of ${runs.length}. ` +
  `Docker VM 1-minute load average before each run: ${Math.min(...runs.map((r) => r.vm_load1))}–${Math.max(...runs.map((r) => r.vm_load1))}.\n`
const noisy = summary.filter((s) => s.spread_pct > 15)
md += `\n## Noise check\n\nCells where the fastest and slowest repeat differ by more than 15% of the median: ${noisy.length} of ${summary.length}.\n`
for (const s of noisy) md += `- ${s.variant} ${s.workload} c=${s.clients}: ${fmt(s.claims_min)}–${fmt(s.claims_max)} claims/s (${s.spread_pct}%)\n`
writeFileSync(join(dir, 'summary.md'), md)

// SVG line chart: claims/s by worker count, one line per variant; emulated (amd64) variants dashed.
const COLORS = ['#2e86ab', '#d1495b', '#334155', '#7c3aed', '#edae49', '#0f766e', '#94a3b8', '#be185d']
function chart(w, file, { only = variants, labels = {}, colors = {}, title } = {}) {
  const W = 760, H = 460, L = 70, R = 20, T = 50, B = 110
  const series = only.map((v, i) => ({
    label: labels[v] ?? label(v), color: colors[v] ?? COLORS[i % COLORS.length],
    dash: env.variants[v].arch_in_container === 'x86_64' ? '7 5' : '',
    points: clientCounts.map((c) => ({ x: c, y: get(v, w, c)?.claims_per_s })).filter((p) => p.y != null),
  }))
  const maxY = Math.max(...series.flatMap((s) => s.points.map((p) => p.y))) * 1.1
  const raw = maxY / 5
  const p10 = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p10).find((s) => s >= raw)
  const yMax = Math.ceil(maxY / step) * step
  const xs = clientCounts
  const xPos = (c) => (xs.length === 1 ? (L + W - R) / 2 : L + ((Math.log2(c) - Math.log2(xs[0])) / (Math.log2(xs.at(-1)) - Math.log2(xs[0]))) * (W - L - R - 20) + 10)
  const yPos = (v) => T + (1 - v / yMax) * (H - T - B)
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="13">\n`
  svg += `<rect width="${W}" height="${H}" fill="#ffffff"/>\n<text x="${L}" y="28" font-size="16" font-weight="600" fill="#111">` +
    (title ?? `Queue claims per second, ${w === 'skip_locked' ? 'SKIP LOCKED' : w}, ${fmt(runs[0].claims_target)} claims per run (median of ${reps})`) + `</text>\n`
  for (let v = 0; v <= yMax; v += step) {
    svg += `<line x1="${L}" x2="${W - R}" y1="${yPos(v)}" y2="${yPos(v)}" stroke="#e5e7eb"/>`
    svg += `<text x="${L - 8}" y="${yPos(v) + 4}" text-anchor="end" fill="#4b5563">${v.toLocaleString('en-US')}</text>\n`
  }
  for (const c of xs) svg += `<text x="${xPos(c)}" y="${H - B + 20}" text-anchor="middle" fill="#4b5563">${c}</text>\n`
  svg += `<text x="${(L + W - R) / 2}" y="${H - B + 42}" text-anchor="middle" fill="#111">Concurrent workers (pgbench clients)</text>\n`
  svg += `<text transform="translate(18 ${(T + H - B) / 2}) rotate(-90)" text-anchor="middle" fill="#111">Claims per second</text>\n`
  series.forEach((s, i) => {
    const d = s.points.map((p, j) => `${j ? 'L' : 'M'}${xPos(p.x).toFixed(1)},${yPos(p.y).toFixed(1)}`).join(' ')
    svg += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2.5"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>\n`
    for (const p of s.points) svg += `<circle cx="${xPos(p.x).toFixed(1)}" cy="${yPos(p.y).toFixed(1)}" r="3.5" fill="${s.color}"/>`
    const lx = L + (i % 2) * 340
    const ly = H - 46 + Math.floor(i / 2) * 18
    svg += `\n<line x1="${lx}" x2="${lx + 26}" y1="${ly - 4}" y2="${ly - 4}" stroke="${s.color}" stroke-width="3"${s.dash ? ` stroke-dasharray="${s.dash}"` : ''}/>`
    svg += `<text x="${lx + 32}" y="${ly}" fill="#111">${s.label}</text>\n`
  })
  svg += '</svg>\n'
  mkdirSync(join(dir, 'charts'), { recursive: true })
  writeFileSync(join(dir, 'charts', file), svg)
}
for (const w of workloads) chart(w, `${w}-claims.svg`)
if (args.includes('--chart')) {
  const specs = opt('--chart').split(',')
  const only = specs.map((x) => x.split('=')[0])
  const labels = Object.fromEntries(specs.filter((x) => x.includes('=')).map((x) => x.split('=')))
  // Same color per version, dashed when emulated.
  const colors = Object.fromEntries(only.map((v) => [v, env.variants[v].server_version.startsWith('17') ? '#2e86ab' : '#d1495b']))
  chart(workloads[0], opt('--chart-file', 'headline.svg'), { only, labels, colors, title: opt('--chart-title') })
}
console.log(md)
