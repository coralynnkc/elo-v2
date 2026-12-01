import { useState, useEffect, useMemo } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { SEASONS, tournamentName, niceTicks } from '../utils/data'
import { useSeasonData, LoadState } from '../utils/useSeasonData'
import SeasonHeader from '../components/SeasonHeader'

const W = 880
const H = 400
const PAD = { top: 20, right: 150, bottom: 44, left: 44 }
const MAX = 8
const DEFAULT = 5

// Each team's rating at the start of the season and after every tournament up to its
// last. A tournament it skipped carries the rating over unchanged and is drawn dashed.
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
  const [picked, setPicked] = useState(null)  // [{ team, slot }]; slots stay with a team
  const [query, setQuery] = useState('')
  const [focus, setFocus] = useState(null)
  const [hoverX, setHoverX] = useState(null)

  useEffect(() => { setPicked(null); setFocus(null); setQuery('') }, [season])

  const traj = useMemo(() => (data ? trajectories(data.rawHistory) : null), [data])

  if (!SEASONS[season]) return <Navigate to="/" replace />
  if (!data) return <LoadState error={error} retry={retry} />

  const { teams, rawHistory } = data
  const ranked = teams.filter(t => t.Ranked)
  const selected = picked ?? ranked.slice(0, DEFAULT).map((t, i) => ({ team: t.Team, slot: i }))
  const { codes, byTeam } = traj
  const series = selected.filter(s => byTeam.has(s.team)).map(s => ({ ...s, pts: byTeam.get(s.team) }))

  function add(name) {
    const team = teams.find(t => t.Team.toLowerCase() === name.trim().toLowerCase())
    if (!team || selected.some(s => s.team === team.Team) || selected.length >= MAX) return false
    const used = new Set(selected.map(s => s.slot))
    const slot = [...Array(MAX).keys()].find(i => !used.has(i))
    setPicked([...selected, { team: team.Team, slot }])
    return true
  }
  const remove = team => {
    setPicked(selected.filter(s => s.team !== team))
    if (focus === team) setFocus(null)
  }

  // y range from the lines, not the bands: a new team's opening σ would flatten the chart
  const mus = series.flatMap(s => s.pts.map(p => p.mu))
  const lo = mus.length ? Math.floor(Math.min(...mus) - 1.5) : 20
  const hi = mus.length ? Math.ceil(Math.max(...mus) + 1.5) : 30
  const plotW = W - PAD.left - PAD.right
  const plotH = H - PAD.top - PAD.bottom
  const x = i => PAD.left + (i / codes.length) * plotW
  const y = v => PAD.top + (1 - (v - lo) / (hi - lo)) * plotH
  const ticks = niceTicks(lo, hi)

  // End labels in the right gutter at each line's last value, pushed apart to stay legible
  const labels = series
    .map(s => ({ ...s, ly: y(s.pts[s.pts.length - 1].mu) }))
    .sort((a, b) => a.ly - b.ly)
  for (let i = 1; i < labels.length; i++) labels[i].ly = Math.max(labels[i].ly, labels[i - 1].ly + 15)
  const overflow = labels.length ? labels[labels.length - 1].ly - (H - PAD.bottom) : 0
  if (overflow > 0) for (const l of labels) l.ly -= overflow

  function onMove(e) {
    const rect = e.currentTarget.getBoundingClientRect()
    const px = ((e.clientX - rect.left) / rect.width) * W
    const i = Math.round(((px - PAD.left) / plotW) * codes.length)
    setHoverX(Math.max(0, Math.min(codes.length, i)))
  }

  const xLabel = i => (i === 0 ? 'Start' : tournamentName(codes[i - 1]))
  const focused = series.find(s => s.team === focus)
  const hoverRows = hoverX == null ? [] : series
    .map(s => ({ ...s, p: s.pts.find(p => p.x === hoverX) }))
    .filter(s => s.p)
    .sort((a, b) => b.p.mu - a.p.mu)
  const options = teams.filter(t => !selected.some(s => s.team === t.Team))

  return (
    <div className="page">
      <SeasonHeader season={season} rawHistory={rawHistory} view="/trends" />

      <p className="page-intro">
        How each team's rating moved through the season. A dashed stretch is a tournament the
        team skipped, so its rating carried over. Point at a team's name to see the range its
        rating very likely falls in (μ ± 2σ), and move along the chart to read each tournament.
      </p>

      <div className="series-picker">
        {series.map(s => (
          <span
            key={s.team}
            className={`series-chip${focus === s.team ? ' is-focus' : ''}`}
            style={{ '--series': `var(--series-${s.slot + 1})` }}
            onMouseEnter={() => setFocus(s.team)}
            onMouseLeave={() => setFocus(null)}
          >
            <span className="series-swatch" aria-hidden="true" />
            <button type="button" className="series-name" onClick={() => setFocus(f => (f === s.team ? null : s.team))}>
              {s.team}
            </button>
            <button type="button" className="series-remove" aria-label={`Remove ${s.team}`} onClick={() => remove(s.team)}>×</button>
          </span>
        ))}
        {selected.length < MAX ? (
          <form
            className="series-add"
            onSubmit={e => { e.preventDefault(); if (add(query)) setQuery('') }}
          >
            <input
              type="search"
              className="search-box"
              list="trend-teams"
              placeholder="Add a team"
              aria-label="Add a team"
              value={query}
              onChange={e => {
                setQuery(e.target.value)
                // Picking from the list fills the box with an exact name; add it straight away
                if (options.some(t => t.Team === e.target.value) && add(e.target.value)) setQuery('')
              }}
            />
            <datalist id="trend-teams">
              {options.map(t => <option key={t.Team} value={t.Team} />)}
            </datalist>
          </form>
        ) : (
          <span className="dim series-full">Up to {MAX} teams. Remove one to add another.</span>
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
              aria-label={`Ratings through the season for ${series.map(s => s.team).join(', ')}`}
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
              {[...Array(codes.length + 1).keys()].map(i => (
                <text key={i} className="axis-label" x={x(i)} y={H - PAD.bottom + 18 + (i % 2) * 15}
                  textAnchor={i === 0 ? 'start' : i === codes.length ? 'end' : 'middle'}>
                  {xLabel(i)}
                </text>
              ))}

              {focused && (
                <path
                  className="trend-band"
                  clipPath="url(#trend-plot)"
                  style={{ fill: `var(--series-${focused.slot + 1})` }}
                  d={
                    focused.pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.x)},${y(p.mu + 2 * p.sigma)}`).join('') +
                    [...focused.pts].reverse().map(p => `L${x(p.x)},${y(p.mu - 2 * p.sigma)}`).join('') + 'Z'
                  }
                />
              )}

              {series.map(s => (
                <g
                  key={s.team}
                  className={`trend-series${focus && focus !== s.team ? ' is-dim' : ''}`}
                  style={{ '--series': `var(--series-${s.slot + 1})` }}
                >
                  {s.pts.slice(1).map((p, i) => {
                    const prev = s.pts[i]
                    return (
                      <line key={p.x} className={p.attended ? 'trend-line' : 'trend-line is-carried'}
                        x1={x(prev.x)} y1={y(prev.mu)} x2={x(p.x)} y2={y(p.mu)} />
                    )
                  })}
                  {s.pts.map(p => p.attended && (
                    <circle key={p.x} className="trend-dot" cx={x(p.x)} cy={y(p.mu)} r={p.x === hoverX ? 5 : 3.5} />
                  ))}
                  {/* wide invisible stroke so a line is easy to point at */}
                  <polyline
                    className="trend-hit"
                    points={s.pts.map(p => `${x(p.x)},${y(p.mu)}`).join(' ')}
                    onMouseEnter={() => setFocus(s.team)}
                    onMouseLeave={() => setFocus(null)}
                  />
                </g>
              ))}

              {labels.map(l => (
                <text
                  key={l.team}
                  className={`trend-label${focus && focus !== l.team ? ' is-dim' : ''}`}
                  x={PAD.left + plotW + 10}
                  y={l.ly}
                  dy="0.32em"
                >
                  <tspan style={{ fill: `var(--series-${l.slot + 1})` }}>●</tspan> {l.team}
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
                  transform: `translateX(${hoverX > codes.length / 2 ? 'calc(-100% - 12px)' : '12px'})`,
                }}
              >
                <div className="tt-title">{hoverX === 0 ? 'Start of season' : xLabel(hoverX)}</div>
                {hoverRows.map(r => (
                  <div key={r.team} className="tt-row">
                    <span className="series-swatch" style={{ '--series': `var(--series-${r.slot + 1})` }} />
                    <span className="tt-team">{r.team}</span>
                    <span className="tt-value">{r.p.mu.toFixed(1)}</span>
                    <span className="dim tt-rec">
                      {hoverX === 0 ? '' : r.p.attended ? `${r.p.wins}–${r.p.losses}` : 'skipped'}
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
