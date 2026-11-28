/**
 * Audit every composed plugin row's config keys against that row's declared schema.
 *
 * Why: schemastery resolves an object schema permissively by default, so a
 * mistyped key (`treshold`, `prot`, `contians`) keeps its default value and
 * reports nothing. `vendor/schemastery` now rejects unknown keys, and this audit
 * answers the question that flip needs: which composed rows still carry a key
 * their schema does not declare?
 *
 * Input is the two shipped dumps, not a boot: `--dump-config` prints the composed
 * rows (with `!!js` preserved) and `--dump-config-schema` prints the projected
 * JSON Schema per row. Joining them reproduces the configuration-key check
 * without applying any plugin.
 *
 * Exit codes: 0 = every row's keys are declared · 1 = at least one row carries an
 * undeclared key · 2 = could not judge (a dump failed, or the dumps disagree about
 * a row). 2 is not a pass.
 *
 * Scope: top-level keys of each row's config object. Nested objects are not
 * walked — a nested typo still fails at load through Schemastery, it just is not
 * reported by this audit first.
 *
 * Usage:
 *   node scripts/audit-config-keys.ts                     # profile web
 *   node scripts/audit-config-keys.ts --profile headless
 *   node scripts/audit-config-keys.ts --report-only       # exit 0 even with findings
 *   node scripts/audit-config-keys.ts --json
 */

import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { loadCordisYaml } from './cordis-yaml.ts'

const root = resolve(import.meta.dirname, '..')
const CLI_ENTRY = resolve(root, 'apps/cli/src/bin.ts')

/** One composed entry from either dump, flattened to its Loader path. */
interface Row {
  path: string
  id: string | undefined
  name: string | undefined
  config: unknown
}

/** Projected schema facts for one row. */
interface SchemaRow {
  path: string
  id: string | undefined
  name: string | undefined
  status: string
  configRef: string
}

/** Parse arguments; defaults target the `web` profile. */
function parseArgs(argv: string[]): { profile: string; patches: string[]; reportOnly: boolean; json: boolean } {
  const options = { profile: 'web', patches: [] as string[], reportOnly: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--profile') {
      options.profile = argv[index + 1] ?? options.profile
      index += 1
    } else if (arg === '--patch') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error('--patch needs a path')
      options.patches.push(value)
      index += 1
    } else if (arg === '--report-only') options.reportOnly = true
    else if (arg === '--json') options.json = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  return options
}

/** Run one CLI dump and return stdout; a non-JSON/empty result is a judging failure. */
function runDump(args: readonly string[]): string {
  const result = spawnSync(process.execPath, ['--import', 'tsx/esm', CLI_ENTRY, ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  })
  const stdout = result.stdout
  if (stdout.trim() === '') {
    throw new Error(`dump produced no stdout: ${args.join(' ')}\n${result.stderr.slice(-2000)}`)
  }
  return stdout
}

/**
 * Flatten a composed entry list, mirroring the Loader's own paths so both dumps
 * address the same rows. A `config` array is a child collection, not a value.
 * @param entries - parsed entry list
 * @param prefix - path prefix for children
 * @returns rows in source order
 */
function flattenRows(entries: unknown, prefix = ''): Row[] {
  if (!Array.isArray(entries)) return []
  const rows: Row[] = []
  entries.forEach((entry, index) => {
    if (entry === null || typeof entry !== 'object') return
    const record = entry as Record<string, unknown>
    const path = `${prefix}/${String(index)}`
    const id = typeof record.id === 'string' ? record.id : undefined
    const name = typeof record.name === 'string' ? record.name : undefined
    if (Array.isArray(record.config)) {
      rows.push(...flattenRows(record.config, path))
      return
    }
    rows.push({ path, id, name, config: record.config })
  })
  return rows
}

/** Declared keys of one projected config schema, including union branches. */
function declaredKeys(schema: unknown, defs: Record<string, unknown>, depth = 0): Set<string> {
  const keys = new Set<string>()
  if (schema === null || typeof schema !== 'object' || depth > 8) return keys
  const record = schema as Record<string, unknown>
  if (typeof record.$ref === 'string' && record.$ref.startsWith('#/$defs/')) {
    const target = defs[record.$ref.slice('#/$defs/'.length)]
    return declaredKeys(target, defs, depth + 1)
  }
  const properties = record.properties
  if (properties !== null && typeof properties === 'object') {
    for (const key of Object.keys(properties)) keys.add(key)
  }
  for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
    const branches = record[combinator]
    if (!Array.isArray(branches)) continue
    for (const branch of branches) {
      for (const key of declaredKeys(branch, defs, depth + 1)) keys.add(key)
    }
  }
  return keys
}

const options = parseArgs(process.argv.slice(2))
const patchArgs = options.patches.flatMap(patch => ['--patch', patch])
const configSource = runDump(['--profile', options.profile, ...patchArgs, '--dump-config'])
const schemaSource = runDump(['--profile', options.profile, ...patchArgs, '--dump-config-schema'])

const rows = flattenRows(loadCordisYaml(configSource))
let schemaDump: Record<string, unknown>
try {
  schemaDump = JSON.parse(schemaSource) as Record<string, unknown>
} catch (error) {
  console.error(`audit-config-keys: schema dump is not JSON (${error instanceof Error ? error.message : String(error)})`)
  process.exit(2)
}
const defs = (schemaDump.$defs ?? {}) as Record<string, unknown>
const cordis = (schemaDump['x-cordis'] ?? {}) as { entries?: SchemaRow[]; complete?: boolean; diagnostics?: unknown[] }
const schemaRows = new Map<string, SchemaRow>()
for (const entry of cordis.entries ?? []) schemaRows.set(entry.path, entry)

interface Finding {
  path: string
  id?: string | undefined
  name?: string | undefined
  unknown: string[]
  allowed: string[]
}

const findings: Finding[] = []
let judged = 0
let withoutSchema = 0
let unjudged = 0

for (const row of rows) {
  if (row.config === undefined) continue
  if (row.config === null || typeof row.config !== 'object') continue
  const schemaRow = schemaRows.get(row.path)
  if (schemaRow === undefined) {
    unjudged += 1
    continue
  }
  if (schemaRow.status !== 'schema') {
    withoutSchema += 1
    continue
  }
  const schema = (defs[schemaRow.configRef.replace('#/$defs/', '')] ?? {}) as Record<string, unknown>
  const allowed = declaredKeys(schema, defs)
  if (allowed.size === 0) {
    withoutSchema += 1
    continue
  }
  judged += 1
  const unknown = Object.keys(row.config as Record<string, unknown>)
    .filter(key => !allowed.has(key) && !key.startsWith('_'))
  if (unknown.length > 0) {
    findings.push({ path: row.path, id: row.id, name: row.name, unknown, allowed: [...allowed] })
  }
}

if (options.json) {
  console.log(JSON.stringify({ profile: options.profile, judged, withoutSchema, unjudged, findings }, null, 2))
} else {
  for (const finding of findings) {
    console.error(
      `  ✗ ${finding.path} ${finding.name ?? finding.id ?? '(anonymous)'}`
      + `\n      undeclared key(s): ${finding.unknown.join(', ')}`
      + `\n      declared: ${finding.allowed.join(', ')}`,
    )
  }
}

const note = `${judged} row(s) judged, ${withoutSchema} without a projected schema, ${unjudged} row(s) absent from the schema dump`

if (unjudged > 0) {
  console.error(`audit-config-keys: ${unjudged} row(s) carry config but are missing from the schema dump; refusing to call this a pass (${note})`)
  process.exit(2)
}
if (!options.json) {
  if (findings.length === 0) {
    console.log(`audit-config-keys: no undeclared config keys (${options.profile}; ${note}).`)
  } else {
    console.error(`audit-config-keys: ${findings.length} row(s) carry undeclared config keys (${options.profile}; ${note}).`)
  }
}
if (findings.length > 0 && !options.reportOnly) process.exit(1)
if (!cordis.complete) {
  console.error(`audit-config-keys: the schema dump reported incomplete collection (${(cordis.diagnostics ?? []).length} diagnostic(s)); treat the result as partial.`)
}
process.exit(0)
