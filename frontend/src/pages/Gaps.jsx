import { useState, useEffect } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { SEASONS, winProb, tiers, niceTicks } from '../utils/data'
import { useSeasonData, LoadState } from '../utils/useSeasonData'
import SeasonHeader from '../components/SeasonHeader'

const TOP = 25
const CUTOFF = 0.6

const pct = p => `${Math.round(p * 100)}%`

// Each ranked team as a dot at μ with its μ ± 2σ range, grouped into tiers. Hovering
// (or tapping) a team draws a line at its μ and swaps the right column for its chance
// of beating every other team shown.
export default function Gaps() {
  const { season } = useParams()
  const { data, error, retry } = useSeasonData(season)
  const [showAll, setShowAll] = useState(false)
  const [hover, setHover] = useState(null)
  const [pinned, setPinned] = useState(null)
  const [query, setQuery] = useState('')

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
  const focus = shown.find(t => t.Team === (hover ?? pinned)) ?? null

  const lo = Math.floor(Math.min(...shown.map(t => t.Mu - 2 * t.Sigma)))
  const hi = Math.ceil(Math.max(...shown.map(t => t.Mu + 2 * t.Sigma)))
  const x = v => ((v - lo) / (hi - lo)) * 100
  const ticks = niceTicks(lo, hi)

  return (
    <div className="page">
      <SeasonHeader season={season} rawHistory={rawHistory} view="/gaps" />

      <p className="page-intro">
        Each dot is a team's rating, and the bar is the range it very likely falls in
        (μ ± 2σ). Where bars overlap, the order between those teams is mostly noise. A tier
        starts at its top team and holds every team below that the top team would beat less
        than {pct(CUTOFF)} of the time.
      </p>

      <div className={`compare-bar${focus ? ' is-active' : ''}`}>
        {focus ? (
          <>
            <span>
              Comparing <strong>{focus.Team}</strong>. The right column is its chance of
              winning a round against each team.
            </span>
            {pinned && (
              <button type="button" className="retry-button" onClick={() => setPinned(null)}>Clear</button>
            )}
          </>
        ) : (
          <>
            <label htmlFor="gaps-compare">
              Click a team below, or search for one, to see its chances against every other team.
            </label>
            <form onSubmit={e => { e.preventDefault(); pick(query) }}>
              <input
                id="gaps-compare"
                type="search"
                className="search-box"
                list="gaps-teams"
                placeholder="Search for a team"
                value={query}
                onChange={e => {
                  setQuery(e.target.value)
                  if (shown.some(t => t.Team === e.target.value)) pick(e.target.value)
                }}
              />
              <datalist id="gaps-teams">
                {shown.map(t => <option key={t.Team} value={t.Team} />)}
              </datalist>
            </form>
          </>
        )}
      </div>

      {ranked.length > TOP && (
        <div className="table-controls">
          <label className="table-toggle">
            <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
            Show all {ranked.length} ranked teams
          </label>
        </div>
      )}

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
    </div>
  )
}
