import { useState, useEffect, useMemo } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { SEASONS, tournamentName, niceTicks, rankHistory } from '../utils/data'
import { useSeasonData, LoadState } from '../utils/useSeasonData'
import SeasonHeader from '../components/SeasonHeader'

const W = 880
const PAD = { top: 20, right: 160, bottom: 48, left: 44 }
const TOP = 16
const COLORS = 8  // the most hues that stay distinguishable; other lines are neutral
const LABEL_GAP = 15
const START_PINNED = 4

// Each team's rating at the start of the season and after every tournament up to its
// last. A tournament it skipped carries the rating over unchanged and is drawn faded.
function trajectories(rawHistory) {
  const codes = [...new Set(rawHistory.map(m => m.Tournament))]
  const idx = new Map(codes.map((c, i) => [c, i + 1]))  // x 0 is the start of the season
  const byTeam = new Map()
  for (const m of rawHistory) {
    for (const side of ['Aff', 'Neg']) {
      const team = m[side]
      let pts = byTeam.get(team)
      const x = idx.get(m.Tournament)
      if (!pts) {
        pts = [{ x: 0, mu: m[`${side}_Mu_Before`], sigma: m[`${side}_Sigma_Before`], attended: true }]
        byTeam.set(team, pts)
      }
      let last = pts[pts.length - 1]
      while (last.x < x - 1) {  // skipped tournaments
        last = { ...last, x: last.x + 1, attended: false, wins: 0, losses: 0 }
        pts.push(last)
      }
      if (last.x !== x) {
        last = { x, attended: true, wins: 0, losses: 0 }
        pts.push(last)
      }
      last.mu = m[`${side}_Mu_After`]
      last.sigma = m[`${side}_Sigma_After`]
      if (m.Win === side) last.wins++
      else if (m.Win === 'Aff' || m.Win === 'Neg') last.losses++
    }
  }
  return { codes, byTeam }
}

export default function Trends() {
  const { season } = useParams()
  const { data, error, retry } = useSeasonData(season)
  const [extra, setExtra] = useState([])     // teams added from search, beyond the top 16
  const [pinnedState, setPinned] = useState(null)  // [{ team, slot }]; a colour stays with its team
  const [query, setQuery] = useState('')
  const [focus, setFocus] = useState(null)
  const [hoverX, setHoverX] = useState(null)
  const [mode, setMode] = useState('rating')  // 'rating' or 'rank'

  useEffect(() => { setExtra([]); setPinned(null); setFocus(null); setQuery('') }, [season])

  const traj = useMemo(() => (data ? trajectories(data.rawHistory) : null), [data])
  const rankHist = useMemo(() => (data ? rankHistory(data.rawHistory, data.teams) : null), [data])

  if (!SEASONS[season]) return <Navigate to="/" replace />
  if (!data) return <LoadState error={error} retry={retry} />

  const { teams, rawHistory } = data
  const ranked = teams.filter(t => t.Ranked)
  const { codes, byTeam } = traj
  const pinned = pinnedState ?? ranked.slice(0, START_PINNED).map((t, i) => ({ team: t.Team, slot: i }))
  const shownNames = [...ranked.slice(0, TOP).map(t => t.Team), ...extra].filter(n => byTeam.has(n))
  const slotOf = new Map(pinned.map(p => [p.team, p.slot]))
  // Columns: the start, then only tournaments at least one charted team attended, so a
  // tournament none of them went to (Minnesota for the top 16 in 2026–27) isn't a flat gap
  const attendedX = new Set(shownNames.flatMap(n => byTeam.get(n).filter(p => p.attended && p.x > 0).map(p => p.x)))
  // Rank mode has no start column: nobody is ranked before the first tournament
  const byRank = mode === 'rank'
  const cols = [...(byRank ? [] : [0]), ...[...attendedX].sort((a, b) => a - b)]
  const colOf = new Map(cols.map((c, i) => [c, i]))
  const last = cols.length - 1
  // Each point: x (column), v (plotted value), rank ({ rank, of } or null), attended, record
  const series = shownNames.map(team => {
    const raw = new Map(byTeam.get(team).map(p => [p.x, p]))
    const teamRanks = rankHist.ranks.get(team)
    const pts = cols.flatMap((c, i) => {
      const p = raw.get(c)
      const rank = c > 0 ? teamRanks?.[c - 1] ?? null : null
      if (byRank) return rank ? [{ ...(p ?? { attended: false }), x: i, v: rank.rank, rank }] : []
      return p ? [{ ...p, x: i, v: p.mu, rank }] : []
    })
    return { team, slot: slotOf.get(team), pts }
  }).filter(s => s.pts.length)
  // Neutral lines first so coloured ones draw on top
  const drawOrder = [...series].sort((a, b) => (a.slot != null) - (b.slot != null))

  function togglePin(team) {
    if (slotOf.has(team)) return setPinned(pinned.filter(p => p.team !== team))
    if (pinned.length >= COLORS) return
    const used = new Set(pinned.map(p => p.slot))
    const slot = [...Array(COLORS).keys()].find(i => !used.has(i))
    setPinned([...pinned, { team, slot }])
  }
  function add(name) {
    const team = teams.find(t => t.Team.toLowerCase() === name.trim().toLowerCase())
    if (!team || !byTeam.has(team.Team)) return false
    if (!shownNames.includes(team.Team)) setExtra([...extra, team.Team])
    if (!slotOf.has(team.Team) && pinned.length < COLORS) {
      const used = new Set(pinned.map(p => p.slot))
      setPinned([...pinned, { team: team.Team, slot: [...Array(COLORS).keys()].find(i => !used.has(i)) }])
    }
    setFocus(null)
    return true
  }
  function removeChip(team) {
    setPinned(pinned.filter(p => p.team !== team))
    setExtra(extra.filter(t => t !== team))
  }

  // Rating: y range from the lines, not the bands (a new team's opening σ would flatten
  // the chart). Rank: 1 at the top down to the worst rank shown.
  const vs = series.flatMap(s => s.pts.map(p => p.v))
  const plotW = W - PAD.left - PAD.right
  const plotH = Math.max(380, series.length * LABEL_GAP)
  const H = plotH + PAD.top + PAD.bottom
  const x = i => PAD.left + (i / Math.max(last, 1)) * plotW
  let y, ticks
  if (byRank) {
    const worst = vs.length ? Math.max(...vs) : 16
    y = v => PAD.top + ((v - 0.5) / worst) * plotH
    const step = worst > 60 ? 20 : worst > 30 ? 10 : 5
    ticks = [1, ...[...Array(Math.floor(worst / step)).keys()].map(i => (i + 1) * step)]
  } else {
    const lo = vs.length ? Math.floor(Math.min(...vs) - 1.5) : 20
    const hi = vs.length ? Math.ceil(Math.max(...vs) + 1.5) : 30
    y = v => PAD.top + (1 - (v - lo) / (hi - lo)) * plotH
    ticks = niceTicks(lo, hi)
  }

  // End labels in the right gutter at each line's last value, pushed apart to stay legible
  const labels = series
    .map(s => ({ ...s, ly: y(s.pts[s.pts.length - 1].v) }))
    .sort((a, b) => a.ly - b.ly)
  for (let i = 1; i < labels.length; i++) labels[i].ly = Math.max(labels[i].ly, labels[i - 1].ly + LABEL_GAP)
  const overflow = labels.length ? labels[labels.length - 1].ly - (H - PAD.bottom) : 0
  if (overflow > 0) for (const l of labels) l.ly -= overflow

  function onMove(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - rect.left) / rect.width) * W
    const i = Math.round(((px - PAD.left) / plotW) * last)
    setHoverX(Math.max(0, Math.min(last, i)))
  }

  const xLabel = i => (cols[i] === 0 ? 'Start' : tournamentName(codes[cols[i] - 1]))
  const focused = byRank ? null : series.find(s => s.team === focus)
  const hoverRows = hoverX == null ? [] : series
    .map(s => ({ ...s, p: s.pts.find(p => p.x === hoverX) }))
    .filter(s => s.p)
    .sort((a, b) => (byRank ? a.p.v - b.p.v : b.p.v - a.p.v))
  const color = s => (s.slot != null ? `var(--series-${s.slot + 1})` : 'var(--neutral-line)')
  const chips = [...pinned.map(p => p.team), ...extra.filter(t => !slotOf.has(t))]

  return (
    <div className="page">
      <SeasonHeader season={season} rawHistory={rawHistory} view="/trends" />

      <p className="page-intro">
        {byRank ? (
          <>
            Where the top {TOP} teams ranked after each tournament, among this season's ranked
            teams that had debated by then. A faded stretch is a tournament the team skipped;
            its rank can still move as others play.
          </>
        ) : (
          <>
            How the top {TOP} teams' ratings moved through the season. A faded stretch is a
            tournament the team skipped, so its rating carried over. Point at a line or name to
            see the range its rating very likely falls in (μ ± 2σ).
          </>
        )}{' '}
        Click a line to colour it (up to {COLORS}), or search for any other team.
      </p>

      <div className="series-picker">
        <div className="sort-toggle" role="group" aria-label="Chart by">
          <button type="button" className={byRank ? '' : 'active'} aria-pressed={!byRank} onClick={() => setMode('rating')}>Rating</button>
          <button type="button" className={byRank ? 'active' : ''} aria-pressed={byRank} onClick={() => setMode('rank')}>Rank</button>
        </div>
        <form className="series-add" onSubmit={e => { e.preventDefault(); if (add(query)) setQuery('') }}>
          <input
            type="search"
            className="search-box"
            list="trend-teams"
            placeholder="Search for a team"
            aria-label="Search for a team to highlight"
            value={query}
            onChange={e => {
              setQuery(e.target.value)
              // Picking a suggestion fills in an exact name; add it straight away
              if (teams.some(t => t.Team === e.target.value) && add(e.target.value)) setQuery('')
            }}
          />
          <datalist id="trend-teams">
            {teams.filter(t => !slotOf.has(t.Team)).map(t => <option key={t.Team} value={t.Team} />)}
          </datalist>
        </form>
        {chips.map(team => (
          <span
            key={team}
            className={`series-chip${focus === team ? ' is-focus' : ''}`}
            style={{ '--series': slotOf.has(team) ? `var(--series-${slotOf.get(team) + 1})` : 'var(--neutral-line)' }}
            onMouseEnter={() => setFocus(team)}
            onMouseLeave={() => setFocus(null)}
          >
            <span className="series-swatch" aria-hidden="true" />
            <span className="series-name">{team}</span>
            <button type="button" className="series-remove" aria-label={`Remove ${team}`} onClick={() => removeChip(team)}>×</button>
          </span>
        ))}
        {pinned.length >= COLORS && (
          <span className="dim series-full">{COLORS} teams coloured. Remove one to colour another.</span>
        )}
      </div>

      {series.length === 0 ? (
        <p className="empty-chart">Add a team to draw its season.</p>
      ) : (
        <figure className="rating-chart trends-chart">
          <div className="chart-box">
            <svg
              viewBox={`0 0 ${W} ${H}`}
              role="img"
              aria-label={`${byRank ? 'Ranks' : 'Ratings'} through the season for ${series.map(s => s.team).join(', ')}`}
              onMouseMove={onMove}
              onMouseLeave={() => setHoverX(null)}
            >
              <defs>
                <clipPath id="trend-plot">
                  <rect x={PAD.left} y={PAD.top} width={plotW} height={plotH} />
                </clipPath>
              </defs>
              {ticks.map(t => (
                <g key={t}>
                  <line className="grid" x1={PAD.left} x2={PAD.left + plotW} y1={y(t)} y2={y(t)} />
                  <text className="axis-label" x={PAD.left - 8} y={y(t)} dy="0.32em" textAnchor="end">{t}</text>
                </g>
              ))}
              {cols.map((_, i) => (
                <text key={i} className="axis-label" x={x(i)} y={H - PAD.bottom + 17 + (i % 2) * 14}
                  textAnchor={i === 0 && !byRank ? 'start' : i === last ? 'end' : 'middle'}>
                  {xLabel(i)}
                </text>
              ))}

              {focused && (
                <path
                  className="trend-band"
                  clipPath="url(#trend-plot)"
                  style={{ fill: focused.slot != null ? color(focused) : 'var(--text-dim)' }}
                  d={
                    focused.pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.x)},${y(p.mu + 2 * p.sigma)}`).join('') +
                    [...focused.pts].reverse().map(p => `L${x(p.x)},${y(p.mu - 2 * p.sigma)}`).join('') + 'Z'
                  }
                />
              )}

              {drawOrder.map(s => (
                <g
                  key={s.team}
                  className={`trend-series${s.slot != null ? ' is-pinned' : ''}${focus === s.team ? ' is-focus' : focus ? ' is-dim' : ''}`}
                  style={{ '--series': focus === s.team && s.slot == null ? 'var(--text)' : color(s) }}
                >
                  {s.pts.slice(1).map((p, i) => {
                    const prev = s.pts[i]
                    return (
                      <line key={p.x} className={p.attended ? 'trend-line' : 'trend-line is-carried'}
                        x1={x(prev.x)} y1={y(prev.v)} x2={x(p.x)} y2={y(p.v)} />
                    )
                  })}
                  {s.pts.map(p => p.attended && (
                    <circle key={p.x} className="trend-dot" cx={x(p.x)} cy={y(p.v)} r={p.x === hoverX ? 5 : 3.5} />
                  ))}
                  {/* wide invisible stroke so a line is easy to point at */}
                  <polyline
                    className="trend-hit"
                    points={s.pts.map(p => `${x(p.x)},${y(p.v)}`).join(' ')}
                    onMouseEnter={() => setFocus(s.team)}
                    onMouseLeave={() => setFocus(null)}
                    onClick={() => togglePin(s.team)}
                  />
                </g>
              ))}

              {labels.map(l => (
                <text
                  key={l.team}
                  className={`trend-label${l.slot != null ? ' is-pinned' : ''}${focus && focus !== l.team ? ' is-dim' : ''}`}
                  x={PAD.left + plotW + 10}
                  y={l.ly}
                  dy="0.32em"
                  onMouseEnter={() => setFocus(l.team)}
                  onMouseLeave={() => setFocus(null)}
                  onClick={() => togglePin(l.team)}
                >
                  <tspan style={{ fill: color(l) }}>●</tspan> {l.team}
                </text>
              ))}

              {hoverX != null && (
                <line className="crosshair" x1={x(hoverX)} x2={x(hoverX)} y1={PAD.top} y2={H - PAD.bottom} />
              )}
            </svg>

            {hoverX != null && hoverRows.length > 0 && (
              <div
                className="chart-tooltip"
                style={{
                  left: `${(x(hoverX) / W) * 100}%`,
                  top: `${(PAD.top / H) * 100}%`,
                  transform: `translateX(${hoverX > last / 2 ? 'calc(-100% - 12px)' : '12px'})`,
                }}
              >
                <div className="tt-title">{cols[hoverX] === 0 ? 'Start of season' : xLabel(hoverX)}</div>
                {hoverRows.map(r => (
                  <div key={r.team} className={`tt-row${r.slot != null || r.team === focus ? ' is-strong' : ''}`}>
                    <span className="series-swatch" style={{ '--series': color(r) }} />
                    <span className="tt-team">{r.team}</span>
                    <span className="tt-value">{byRank ? `#${r.p.v}` : r.p.mu.toFixed(1)}</span>
                    <span className="dim tt-value">{byRank || !r.p.rank ? '' : `#${r.p.rank.rank}`}</span>
                    <span className="dim tt-rec">
                      {cols[hoverX] === 0 ? '' : r.p.attended ? `${r.p.wins}–${r.p.losses}` : 'skipped'}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </figure>
      )}

      <p className="table-note">
        Ratings here are the season fit as it stood after each tournament, from the team's
        own rounds so far. The last point is the team's rating on the{' '}
        <Link to={`/${season}`}>rankings</Link>.
      </p>
    </div>
  )
}
