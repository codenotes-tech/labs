#!/usr/bin/env node
// Start one container per image with the benchmark's settings, dump every server
// setting (SHOW ALL via pg_settings), and list each difference between them.
//
//   node settings-diff.mjs                     # postgres:17 vs postgres:18
//   node settings-diff.mjs postgres:17 codenotes-local/postgres:18.3
//
// Writes results/settings/<image>.tsv and results/settings/diff.md.

import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const COMPOSE = join(HERE, 'docker-compose.yml')
const images = process.argv.slice(2).length ? process.argv.slice(2) : ['postgres:17', 'postgres:18']
const slug = (image) => image.replace(/[^a-z0-9.]+/gi, '_')

function compose(image, args) {
  const r = spawnSync('docker', ['compose', '-p', `pg1718-settings-${slug(image)}`.toLowerCase().replace(/[^a-z0-9_-]/g, '-'),
    '-f', COMPOSE, ...args], { env: { ...process.env, PG_IMAGE: image }, encoding: 'utf8', maxBuffer: 64 << 20 })
  if (r.status !== 0) throw new Error(`${args.join(' ')}: ${r.stdout}${r.stderr}`)
  return r.stdout.trim()
}
const psql = (image, sql) => compose(image, ['exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'bench', '-tAq', '-F', '\t', '-c', sql])
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const settings = {}
const versions = {}
for (const image of images) {
  compose(image, ['up', '-d', '--wait'])
  try {
    for (let i = 0; ; i++) {
      try { psql(image, 'SELECT 1'); break } catch (e) { if (i > 60) throw e; await sleep(1000) }
    }
    versions[image] = psql(image, 'SELECT version()')
    // Setting values plus unit; skip settings that only describe the container instance.
    const rows = psql(image, `SELECT name, setting, coalesce(unit, ''), source FROM pg_settings ORDER BY name`)
    writeFileSync(join(mkdirSync(join(HERE, 'results', 'settings'), { recursive: true }) ?? join(HERE, 'results', 'settings'), `${slug(image)}.tsv`),
      'name\tsetting\tunit\tsource\n' + rows + '\n')
    settings[image] = Object.fromEntries(rows.split('\n').map((l) => l.split('\t')).map(([n, s, u, src]) => [n, { value: u ? `${s} ${u}` : s, src }]))
  } finally {
    compose(image, ['down', '-v'])
  }
}

const [a, b] = images
const names = [...new Set([...Object.keys(settings[a]), ...Object.keys(settings[b])])].sort()
const lines = [`# Server settings: ${a} vs ${b}`, '', `- ${a}: ${versions[a]}`, `- ${b}: ${versions[b]}`, '',
  'Same command-line settings for both (see docker-compose.yml). Every setting whose value differs, or that exists in only one version:', '',
  `| Setting | ${a} | ${b} |`, '|---|---|---|']
let differ = 0
for (const name of names) {
  const va = settings[a][name]?.value ?? '(absent)'
  const vb = settings[b][name]?.value ?? '(absent)'
  if (va !== vb) { lines.push(`| \`${name}\` | ${va} | ${vb} |`); differ++ }
}
lines.push('', `${differ} of ${names.length} settings differ.`)
writeFileSync(join(HERE, 'results', 'settings', 'diff.md'), lines.join('\n') + '\n')
console.log(lines.join('\n'))
