import Papa from 'papaparse'

export const CURRENT_SEASON = 'arms'

// Keys and file names match SEASONS in coding/pipeline.py; listed newest first
export const SEASONS = {
  arms: { label: '2026–27', teams: 'teams_arms.csv', history: 'match_history_arms.csv' },
  labor: { label: '2025–26', teams: 'teams_labor.csv', history: 'match_history.csv' },
  energy: { label: '2024–25', teams: 'teams_energy.csv', history: 'match_history_energy.csv' },
  nukes: { label: '2023–24', teams: 'teams_nukes.csv', history: 'match_history_nukes.csv' },
  personhood: { label: '2022–23', teams: 'teams_personhood.csv', history: 'match_history_personhood.csv' },
  antitrust: { label: '2021–22', teams: 'teams_antitrust.csv', history: 'match_history_antitrust.csv' },
  alliances: { label: '2020–21', teams: 'teams_alliances.csv', history: 'match_history_alliances.csv' },
}

const TOURNAMENT_NAMES = {
  nu: 'Northwestern',
  nu1: 'Northwestern 1',
  nu2: 'Northwestern 2',
  harvardrr: 'Harvard RR',
  kentuckyrr: 'Kentucky RR',
  uk: 'Kentucky',
  minn: 'Minnesota',
  gonzaga: 'Gonzaga',
  wake: 'Wake Forest',
  gt: 'Georgetown',
  georgetown: 'Georgetown',
  harvard: 'Harvard',
  fullertown: 'Fullerton–Georgetown',
  longbeach: 'Long Beach',
  dartmouthrr: 'Dartmouth RR',
  texas: 'Texas',
  ada: 'ADA',
  ndt: 'NDT',
}

const ELIM_LABELS = {
  triples: 'Triples',
  dubs: 'Doubles',
  octas: 'Octafinals',
  quarters: 'Quarterfinals',
  semis: 'Semifinals',
  semis_2: 'Third Place',
  finals: 'Finals',
}

export function tournamentName(tournament) {
  return TOURNAMENT_NAMES[tournament] || tournament.toUpperCase()
}

export function formatRound(tournament, roundLabel) {
  const r = isNaN(Number(roundLabel))
    ? (ELIM_LABELS[roundLabel] || roundLabel)
    : `R${roundLabel}`
  return `${tournamentName(tournament)} ${r}`
}

// Tournament display names in chronological order (history rows are chronological)
export function getTournaments(rawHistory) {
  return [...new Set(rawHistory.map(m => m.Tournament))].map(tournamentName)
}

// One parse per file, shared by every caller
const _files = {}

function parseCsv(file) {
  _files[file] ??= fetch(`${import.meta.env.BASE_URL}data/${file}`)
    .then(res => {
      if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`)
      return res.text()
    })
    .then(text => Papa.parse(text, { header: true, dynamicTyping: true, skipEmptyLines: true }).data)
    .catch(err => {
      delete _files[file]  // so a retry fetches again
      throw err
    })
  return _files[file]
}

export async function loadTeams(season) {
  const teams = await parseCsv(SEASONS[season].teams)
  // Teams below the pipeline's MIN_TOURNAMENTS are exported with Ranked = False
  for (const t of teams) t.Ranked = t.Ranked !== false && t.Ranked !== 'False'
  return teams
}

export async function loadData(season) {
  const [teams, rawHistory] = await Promise.all([
    loadTeams(season),
    parseCsv(SEASONS[season].history),
  ])
  return { teams, rawHistory }
}

// β in coding/pipeline.py: the spread of a single round's performance around a team's μ
export const BETA = 5

// Standard normal CDF (Abramowitz–Stegun 7.1.26, error < 1.5e-7)
function phi(x) {
  const z = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * z)
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z)
  return 0.5 * (1 + (x < 0 ? -erf : erf))
}

// The model's chance that team a beats team b in one round, counting both teams' σ
export function winProb(a, b) {
  return phi((a.Mu - b.Mu) / Math.sqrt(2 * BETA * BETA + a.Sigma ** 2 + b.Sigma ** 2))
}

// Groups teams (sorted by μ) into tiers. A tier opens with its top team and takes each
// team below that the top team would beat less than `cutoff` of the time. Measuring from
// the top team, not the neighbour, keeps a long run of close pairs from chaining into one tier.
export function tiers(teams, cutoff = 0.6) {
  const out = []
  for (const t of teams) {
    const cur = out[out.length - 1]
    if (cur && winProb(cur[0], t) < cutoff) cur.push(t)
    else out.push([t])
  }
  return out
}

export function niceTicks(lo, hi) {
  const range = hi - lo
  const step = range > 30 ? 10 : range > 12 ? 5 : range > 5 ? 2 : 1
  const ticks = []
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t)
  return ticks
}

// Each ranked team's rank after every tournament, by ratings as they stood then (each
// team's μ after its latest tournament), among this season's ranked teams that had debated
// by that point. After the last tournament this matches the leaderboard. Returns
// { codes, ranks }: ranks.get(team)[k] is { rank, of } after tournament k, or null before
// the team's first tournament.
export function rankHistory(rawHistory, teams) {
  const eligible = new Set(teams.filter(t => t.Ranked).map(t => t.Team))
  const codes = [...new Set(rawHistory.map(m => m.Tournament))]
  const mu = new Map(), ranks = new Map()
  codes.forEach((code, k) => {
    const here = new Set()
    for (const m of rawHistory) {
      if (m.Tournament !== code) continue
      mu.set(m.Aff, m.Aff_Mu_After)
      mu.set(m.Neg, m.Neg_Mu_After)
      here.add(m.Aff).add(m.Neg)
    }
    const order = [...mu.keys()].filter(t => eligible.has(t)).sort((a, b) => mu.get(b) - mu.get(a))
    for (const t of order) {
      if (!ranks.has(t)) ranks.set(t, Array(codes.length).fill(null))
    }
    order.forEach((t, i) => { ranks.get(t)[k] = { rank: i + 1, of: order.length } })
  })
  return { codes, ranks }
}

// Wins by each team over each opponent: h2h[winner][loser] = count
export function headToHead(rawHistory) {
  const h2h = {}
  for (const m of rawHistory) {
    if (m.Win !== 'Aff' && m.Win !== 'Neg') continue
    const [w, l] = m.Win === 'Aff' ? [m.Aff, m.Neg] : [m.Neg, m.Aff]
    h2h[w] ??= {}
    h2h[w][l] = (h2h[w][l] ?? 0) + 1
  }
  return h2h
}

// The pipeline's cross-season debater ids ("Emory/c.yang|Emory/j.stumpff"), in Debaters
// order. An id stays with a person through transfers and tells same-surname teammates apart.
export function debaterIds(team) {
  if (!team.Debaters || !team.Debater_IDs) return []
  const ids = team.Debater_IDs.split('|')
  return team.Debaters.split(' & ').map((name, i) => ({ name, id: ids[i] }))
}

// Teams in other seasons sharing a debater with this one, newest season first
export async function otherSeasonTeams(season, team) {
  const debaters = debaterIds(team)
  if (debaters.length === 0) return []
  const found = []
  for (const other of Object.keys(SEASONS)) {
    if (other === season) continue
    let teams
    try { teams = await loadTeams(other) } catch { continue }
    for (const t of teams) {
      const theirs = new Set(debaterIds(t).map(d => d.id))
      const shared = debaters.filter(d => theirs.has(d.id)).map(d => d.name)
      if (shared.length) found.push({ season: other, team: t, shared })
    }
  }
  return found
}

export function getTeamMatches(rawHistory, teamName) {
  return rawHistory
    .filter(m => m.Aff === teamName || m.Neg === teamName)
    .map(m => {
      const isAff = m.Aff === teamName
      const delta = isAff ? m.Aff_Mu_Delta : m.Neg_Mu_Delta
      return {
        round: m.Round,
        tournament: m.Tournament,
        tournamentName: tournamentName(m.Tournament),
        roundLabel: m.Round_Label,
        roundDisplay: formatRound(m.Tournament, String(m.Round_Label)),
        side: isAff ? 'Aff' : 'Neg',
        opponent: isAff ? m.Neg : m.Aff,
        win: m.Win === (isAff ? 'Aff' : 'Neg'),
        delta,
        muBefore: isAff ? m.Aff_Mu_Before : m.Neg_Mu_Before,
        muAfter: isAff ? m.Aff_Mu_After : m.Neg_Mu_After,
        absDelta: Math.abs(delta),
      }
    })
}
