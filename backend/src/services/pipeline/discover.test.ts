import { describe, expect, it } from 'vitest'
import { clip, laneStarts, mapRowsOf, shapeCandidates, type MapRows } from './discover'

const rows: MapRows = { active: [{ slug: 'regional-lists', approach: 'a' }, { slug: 'job-posts', approach: 'b' }], closed: [], pinned: null }
const reported = {
  name: 'Acme',
  organizationName: '',
  websiteUrl: 'https://acme.example',
  overview: 'Makes things.',
  industry: 'SaaS',
  country: 'US',
  employeeBand: null,
  matchReason: 'Listed as a call center.',
  priority: 2,
  sourceUrls: ['https://list.example/a', 'https://list.example/a', 'not a url'],
  signals: [{ text: '2026-11-01: hiring', sourceUrls: ['https://acme.example/jobs'] }, { text: '2026-10-01: funding', sourceUrls: [] }],
  row: 'regional-lists',
}

describe('shapeCandidates', () => {
  it('holds a reported candidate to the candidate shape', () => {
    const [c] = shapeCandidates([reported], rows, ['SaaS'])
    expect(c).toMatchObject({
      organizationName: 'Acme',
      industry: 'SaaS',
      country: 'US',
      matchSourceUrls: ['https://list.example/a'],
      discoveryStrategy: 'regional-lists',
      signals: [{ text: '2026-11-01: hiring', sourceUrls: ['https://acme.example/jobs'] }],
    })
    expect(c).not.toHaveProperty('employeeBand')
  })
  it('tags only an active row, or the pinned one', () => {
    const base = { ...reported, sourceUrls: [], signals: [] }
    expect(shapeCandidates([{ ...base, row: 'closed-row' }], rows, [])[0]).not.toHaveProperty('discoveryStrategy')
    expect(shapeCandidates([{ ...base, row: null }], { ...rows, pinned: 'job-posts' }, [])[0]?.discoveryStrategy).toBe('job-posts')
  })
  it('drops a candidate it cannot hold and clamps the rest', () => {
    const base = { ...reported, sourceUrls: [], signals: [] }
    expect(shapeCandidates([{ ...base, websiteUrl: 'acme' }, { ...base, name: ' ' }], rows, [])).toEqual([])
    expect(shapeCandidates([{ ...base, priority: 9, industry: 'Unknown', country: 'usa' }], rows, ['SaaS'])[0]).toMatchObject({ priority: 5, industry: 'Other' })
  })
})

describe('mapRowsOf', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, n))
  const strategy = (slug: string, archivedAt: Date | null) => ({ slug, approach: `where ${slug} looks`, archivedAt })

  it('splits active from closed and keeps only what the search is shown', () => {
    const rows = mapRowsOf([strategy('live', null), strategy('old', day(1)), strategy('recent', day(9))], 'live')
    expect(rows).toEqual({
      active: [{ slug: 'live', approach: 'where live looks' }],
      closed: [{ slug: 'recent', approach: 'where recent looks' }, { slug: 'old', approach: 'where old looks' }],
      pinned: 'live',
    })
  })
  it('shows the ten most recently closed', () => {
    const closed = mapRowsOf(Array.from({ length: 12 }, (_, i) => strategy(`s${i + 1}`, day(i + 1))), null).closed
    expect(closed.map((r) => r.slug)).toEqual(['s12', 's11', 's10', 's9', 's8', 's7', 's6', 's5', 's4', 's3'])
  })
})

describe('laneStarts', () => {
  const active = (...slugs: string[]): MapRows => ({ active: slugs.map((slug) => ({ slug, approach: slug })), closed: [], pinned: null })

  it('gives each row a searcher, and sends the rest past the map', () => {
    expect(laneStarts(active('a', 'b'), 4)).toEqual([
      { rows: ['a'], beyond: false },
      { rows: ['b'], beyond: false },
      { rows: ['a'], beyond: true },
      { rows: ['b'], beyond: true },
    ])
  })
  it('leaves no row without a searcher when the rows outnumber them', () => {
    expect(laneStarts(active('a', 'b', 'c', 'd', 'e'), 2)).toEqual([
      { rows: ['a', 'c', 'e'], beyond: false },
      { rows: ['b', 'd'], beyond: false },
    ])
  })
  it('keeps every searcher on the pinned row', () => {
    expect(laneStarts({ ...active('a', 'b', 'c'), pinned: 'b' }, 3)).toEqual([
      { rows: ['b'], beyond: false },
      { rows: ['b'], beyond: true },
      { rows: ['b'], beyond: true },
    ])
  })
  it('sends every searcher past the map when there is no row', () => {
    expect(laneStarts(active(), 2)).toEqual([{ rows: [], beyond: true }, { rows: [], beyond: true }])
  })
})

describe('clip', () => {
  it('keeps a text within the length and cuts one past it', () => {
    expect(clip('  looked at the lists  ', 40)).toBe('looked at the lists')
    expect(clip('abcdef', 6)).toBe('abcdef')
    expect(clip('abcdefg', 6)).toBe('abcdef')
    expect(clip('abc   defg', 6)).toBe('abc')
  })
})
