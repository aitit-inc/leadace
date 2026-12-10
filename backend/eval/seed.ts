// A cycle target that starts where a production project stands today, read
// with what production's search reads with: its documents, strategies and
// countries as spec.json; its map, closed strategies and holdings as seed.json.
//
// Read-only, one project, under its tenant's RLS. The output holds the
// project's organizations' domains: it stays in data.local.
//
//   npx tsx --env-file=.env.production eval/seed.ts <target> --tenant <tenantId> --project <projectId>
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { and, eq, sql } from 'drizzle-orm'
import { withDb } from '../src/db/connection'
import { runWithRls } from '../src/db/rls'
import { organizations, projectProspects, prospects } from '../src/db/schema'
import { asProjectId, asTenantId } from '../src/domain/ids'
import { utcDateKey } from '../src/domain/time'
import { loadKnownOrganizations } from '../src/services/discovery-evidence'
import { listDiscoveryStrategiesById } from '../src/services/discovery-strategies'
import { loadDoc, requireStrategyDocs } from '../src/services/pipeline/context'
import { mapRowsOf } from '../src/services/pipeline/discover'
import { loadProjectOutboundAllowlist } from '../src/services/project-settings'
import { DATA, specSchema, writeJson } from './common'

function arg(name: 'tenant' | 'project'): string {
  const i = process.argv.indexOf(`--${name}`)
  const value = i === -1 ? undefined : process.argv[i + 1]
  if (!value) throw new Error(`--${name} is required`)
  return value
}

async function main(): Promise<void> {
  const target = process.argv[2]
  if (!target || target.startsWith('--')) throw new Error('usage: seed.ts <target> --tenant <tenantId> --project <projectId>')
  const tenantId = asTenantId(arg('tenant'))
  const projectId = asProjectId(arg('project'))
  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl) throw new Error('DATABASE_URL is not set (run with --env-file=.env.production)')
  const dir = resolve(DATA, target)
  // The runs of a target are compared on one start.
  if (existsSync(resolve(dir, 'spec.json'))) throw new Error(`${target} already has a spec.json: name a new target`)

  const data = await withDb(databaseUrl, (db) =>
    runWithRls(db, tenantId, async (tx) => {
      await tx.execute(sql`set transaction read only`)
      const docs = await requireStrategyDocs(tx, tenantId, projectId)
      if (!docs.ok) throw new Error(docs.error)
      const [map, allowlist, strategies, domains] = await Promise.all([
        loadDoc(tx, tenantId, projectId, 'search_notes'),
        loadProjectOutboundAllowlist(tx, projectId),
        listDiscoveryStrategiesById(tx, projectId),
        tx
          .selectDistinct({ domain: organizations.domain })
          .from(projectProspects)
          .innerJoin(prospects, eq(prospects.id, projectProspects.prospectId))
          .innerJoin(organizations, eq(organizations.id, prospects.organizationId))
          .where(and(eq(projectProspects.tenantId, tenantId), eq(projectProspects.projectId, projectId))),
      ])
      const held = await loadKnownOrganizations(tx, tenantId, projectId, domains.map((d) => d.domain))
      return { ...docs.value, map, targetCountries: allowlist.targetCountries, rows: mapRowsOf(strategies, null), held }
    }),
  )

  const spec = specSchema.parse({
    slug: target,
    frozenAt: utcDateKey(),
    business: data.business,
    salesStrategy: data.salesStrategy,
    targetCountries: data.targetCountries,
    // count is what the per-strategy search of run.ts asked for; cycle.ts reads slug and approach only.
    strategies: data.rows.active.map((s) => ({ ...s, count: 10 })),
  })
  mkdirSync(dir, { recursive: true })
  writeJson(resolve(dir, 'spec.json'), spec)
  writeJson(resolve(dir, 'seed.json'), {
    map: data.map,
    closed: data.rows.closed,
    held: Object.fromEntries([...data.held].map(([domain, known]) => [domain, { prospects: known.prospects, judgedPages: [...known.judgedPages] }])),
  })
  console.log(`${target}: ${spec.strategies.length} strategies, ${data.rows.closed.length} closed, ${data.held.size} domains held, map ${data.map?.length ?? 0} chars → ${dir}`)
}

main().catch((e: unknown) => {
  console.error(e)
  process.exit(1)
})
