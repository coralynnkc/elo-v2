import { useState, useEffect, useMemo } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { SEASONS, winProb, tiers, niceTicks, rankHistory } from '../utils/data'
import { useSeasonData, LoadState } from '../utils/useSeasonData'
import SeasonHeader from '../components/SeasonHeader'

const TOP = 25
const CUTOFF = 0.6

const pct = p => `${Math.round(p * 100)}%`

// Rating view: each ranked team as a dot at μ with its μ ± 2σ range, grouped into tiers.
// Hovering (or tapping) a team draws a line at its μ and swaps the right column for its
// chance of beating every other team shown. Rank range view: each team's best to worst
// rank after any tournament this season, with a dot at its rank now.
export default function Gaps() {
  const { season } = useParams()
  const { data, error, retry } = useSeasonData(season)
  const [showAll, setShowAll] = useState(false)
  const [hover, setHover] = useState(null)
  const [pinned, setPinned] = useState(null)
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState('rating')  // 'rating' or 'rank'
  const ranges = useMemo(() => {
    if (!data) return new Map()
    const { ranks } = rankHistory(data.rawHistory, data.teams)
    return new Map([...ranks].map(([team, r]) => {
      const rs = r.filter(Boolean).map(x => x.rank)
      return [team, { best: Math.min(...rs), worst: Math.max(...rs), path: rs }]
    }))
  }, [data])

  useEffect(() => { setPinned(null); setHover(null); setQuery('') }, [season])

  if (!SEASONS[season]) return <Navigate to="/" replace />
  if (!data) return <LoadState error={error} retry={retry} />

  const { teams, rawHistory } = data
  const ranked = teams.filter(t => t.Ranked)
  const shown = showAll ? ranked : ranked.slice(0, TOP)
  const groups = tiers(shown, CUTOFF)
  const rank = new Map(ranked.map((t, i) => [t.Team, i + 1]))
  const pick = name => {
    const t = shown.find(t => t.Team.toLowerCase() === name.trim().toLowerCase())
    if (t) { setPinned(t.Team); setQuery('') }
  }
  const nameWidth = Math.max(...shown.map(t => t.Team.length)) + 1
  const byRank = mode === 'rank'
  const focus = byRank ? null : shown.find(t => t.Team === (hover ?? pinned)) ?? null

  const lo = Math.floor(Math.min(...shown.map(t => t.Mu - 2 * t.Sigma)))
  const hi = Math.ceil(Math.max(...shown.map(t => t.Mu + 2 * t.Sigma)))
  const x = v => ((v - lo) / (hi - lo)) * 100
  const ticks = niceTicks(lo, hi)

  return (
    <div className="page">
      <SeasonHeader season={season} rawHistory={rawHistory} view="/gaps" />

      <p className="page-intro">
        {byRank ? (
          <>
            Each bar runs from a team's best rank to its worst after any tournament this season,
            by ratings as they stood then. The dot is where it ranks now. A long bar is a team
            that has moved a lot; a short one has held its place. The scale gives the top places
            more room, since moving from #2 to #4 means more than #40 to #42.
          </>
        ) : (
          <>
            Each dot is a team's rating, and the bar is the range it very likely falls in
            (μ ± 2σ). Where bars overlap, the order between those teams is mostly noise. A tier
            starts at its top team and holds every team below that the top team would beat less
            than {pct(CUTOFF)} of the time. Click a team or search for one to see its chance of
            beating each of the others.
          </>
        )}
      </p>

      <div className="table-controls">
        <div className="sort-toggle" role="group" aria-label="Show">
          <button type="button" className={byRank ? '' : 'active'} aria-pressed={!byRank} onClick={() => setMode('rating')}>Rating</button>
          <button type="button" className={byRank ? 'active' : ''} aria-pressed={byRank} onClick={() => { setMode('rank'); setPinned(null) }}>Rank range</button>
        </div>
        {!byRank && <form onSubmit={e => { e.preventDefault(); pick(query) }}>
          <input
            type="search"
            className="search-box"
            list="gaps-teams"
            placeholder="Search for a team"
            aria-label="Search for a team to compare"
            value={query}
            onChange={e => {
              setQuery(e.target.value)
              if (shown.some(t => t.Team === e.target.value)) pick(e.target.value)
            }}
          />
          <datalist id="gaps-teams">
            {shown.map(t => <option key={t.Team} value={t.Team} />)}
          </datalist>
        </form>}
        {pinned && !byRank && (
          <span className="series-chip" style={{ '--series': 'var(--accent)' }}>
            <span className="series-swatch" aria-hidden="true" />
            <span className="series-name">Comparing {pinned}</span>
            <button type="button" className="series-remove" aria-label="Stop comparing" onClick={() => setPinned(null)}>×</button>
          </span>
        )}
        {ranked.length > TOP && (
          <label className="table-toggle">
            <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
            Show all {ranked.length} ranked teams
          </label>
        )}
      </div>

      {byRank ? <RankRanges teams={shown} ranges={ranges} rank={rank} season={season} nameWidth={nameWidth} /> : (
      <div className="ladder" style={{ '--ladder-name': `${nameWidth}ch` }} onMouseLeave={() => setHover(null)}>
        <div className="ladder-row ladder-axis" aria-hidden="true">
          <span />
          <span />
          <div className="ladder-track">
            {ticks.map(t => (
              <span key={t} className="ladder-tick-label" style={{ left: `${x(t)}%` }}>{t}</span>
            ))}
          </div>
          <span className="ladder-value dim">{focus ? 'Its odds' : 'Rating'}</span>
        </div>

        {groups.map((group, g) => (
          <section key={group[0].Team} className="ladder-tier" aria-label={`Tier ${g + 1}`}>
            <div className="ladder-tier-label">
              Tier {g + 1}
              <span className="dim">
                {' '}· {group.length === 1 ? 'clear of the next team' : `${group.length} teams`}
              </span>
            </div>
            {group.map((t, k) => {
              const above = k > 0 ? group[k - 1] : g > 0 ? groups[g - 1].at(-1) : null
              const isFocus = focus?.Team === t.Team
              const p = focus && !isFocus ? winProb(focus, t) : null
              return (
                <div
                  key={t.Team}
                  className={`ladder-row${isFocus ? ' is-focus' : ''}`}
                  onMouseEnter={() => setHover(t.Team)}
                  onClick={() => setPinned(prev => (prev === t.Team ? null : t.Team))}
                  title={
                    `${t.Team}: μ ${t.Mu.toFixed(2)}, likely ${(t.Mu - 2 * t.Sigma).toFixed(1)}–${(t.Mu + 2 * t.Sigma).toFixed(1)}` +
                    (above ? `. ${above.Team} would beat them ${pct(winProb(above, t))} of the time` : '')
                  }
                >
                  <span className="ladder-rank dim">{rank.get(t.Team)}</span>
                  <Link
                    className="ladder-name"
                    to={`/${season}/team/${encodeURIComponent(t.Team)}`}
                    onClick={e => e.stopPropagation()}
                  >
                    {t.Team}
                  </Link>
                  <div className="ladder-track">
                    {ticks.map(tk => <span key={tk} className="ladder-grid" style={{ left: `${x(tk)}%` }} />)}
                    {focus && <span className="ladder-focus-line" style={{ left: `${x(focus.Mu)}%` }} />}
                    <span
                      className="ladder-range"
                      style={{ left: `${x(t.Mu - 2 * t.Sigma)}%`, width: `${x(t.Mu + 2 * t.Sigma) - x(t.Mu - 2 * t.Sigma)}%` }}
                    />
                    <span className="ladder-dot" style={{ left: `${x(t.Mu)}%` }} />
                  </div>
                  <span className="ladder-value">
                    {p == null ? t.Mu.toFixed(1) : (
                      <span className={p >= 0.5 ? 'positive' : 'negative'}>{pct(p)}</span>
                    )}
                  </span>
                </div>
              )
            })}
          </section>
        ))}
      </div>
      )}
    </div>
  )
}

// Best-to-worst rank bars for the Rank range view.
function RankRanges({ teams, ranges, rank, season, nameWidth }) {
  const worst = Math.max(...teams.map(t => ranges.get(t.Team)?.worst ?? 1))
  // Rank 1 at the right, matching the rating view, where stronger teams sit right. A log
  // scale gives the top places room: moving 2 → 4 matters more than 40 → 42.
  const lo = Math.log(0.8), hi = Math.log(Math.max(worst, 2) * 1.15)
  const x = r => ((hi - Math.log(r)) / (hi - lo)) * 100
  const ticks = [1, 2, 5, 10, 20, 50, 100, 200].filter(t => t <= worst * 1.15)
  const fmt = r => (r.best === r.worst ? `${r.best}` : `${r.best}–${r.worst}`)

  return (
    <div className="ladder" style={{ '--ladder-name': `${nameWidth}ch` }}>
      <div className="ladder-row ladder-axis" aria-hidden="true">
        <span />
        <span />
        <div className="ladder-track">
          {ticks.map(t => (
            <span key={t} className="ladder-tick-label" style={{ left: `${x(t)}%` }}>{t === 1 ? '#1' : t}</span>
          ))}
        </div>
        <span className="ladder-value dim">Range</span>
      </div>
      <section className="ladder-tier">
        {teams.map(t => {
          const r = ranges.get(t.Team)
          const now = rank.get(t.Team)
          return (
            <div
              key={t.Team}
              className="ladder-row is-static"
              title={r ? `${t.Team}: ranked #${now} now; between #${r.best} and #${r.worst} this season (${r.path.join(' → ')})` : t.Team}
            >
              <span className="ladder-rank dim">{now}</span>
              <Link className="ladder-name" to={`/${season}/team/${encodeURIComponent(t.Team)}`}>{t.Team}</Link>
              <div className="ladder-track">
                {ticks.map(tk => <span key={tk} className="ladder-grid" style={{ left: `${x(tk)}%` }} />)}
                {r && (
                  <span
                    className="ladder-range"
                    style={{ left: `${x(r.worst)}%`, width: `${Math.max(x(r.best) - x(r.worst), 0)}%` }}
                  />
                )}
                <span className="ladder-dot" style={{ left: `${x(now)}%` }} />
              </div>
              <span className="ladder-value">{r ? fmt(r) : '–'}</span>
            </div>
          )
        })}
      </section>
    </div>
  )
}
