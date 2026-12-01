import { useState } from 'react'
import { Link, Navigate, useParams } from 'react-router-dom'
import { SEASONS, headToHead, winProb } from '../utils/data'
import { useSeasonData, LoadState } from '../utils/useSeasonData'
import SeasonHeader from '../components/SeasonHeader'

const SIZE = 16

// Cell fill from the model's chance that the row team wins: blue above 50%, red below, the
// plain surface at a coin flip. Strength grows with the distance from 50% and tops out at 75%
// for a sure thing, so the cell text stays readable; the legend gradient in index.css uses
// the same scale. --h2h-k softens every fill in light mode.
function cellColor(p) {
  const strength = Math.round(Math.abs(p - 0.5) * 2 * 75)
  const hue = p > 0.5 ? 'var(--favored)' : 'var(--unfavored)'
  return `color-mix(in srgb, ${hue} calc(${strength}% * var(--h2h-k)), var(--surface))`
}

export default function HeadToHead() {
  const { season } = useParams()
  const { data, error, retry } = useSeasonData(season)
  const [hover, setHover] = useState(null)

  if (!SEASONS[season]) return <Navigate to="/" replace />
  if (!data) return <LoadState error={error} retry={retry} />

  const { teams, rawHistory } = data
  const top = teams.filter(t => t.Ranked).slice(0, SIZE)
  const h2h = headToHead(rawHistory)
  const wins = (a, b) => h2h[a.Team]?.[b.Team] ?? 0

  return (
    <div className="page">
      <SeasonHeader season={season} rawHistory={rawHistory} view="/h2h" />

      <p className="table-note">
        Each cell is the model's chance that the <strong>row</strong> team beats the column
        team in one round, from both teams' ratings and σ. Underneath is the row team's record
        against them this season, for pairs that have met.
      </p>

      <div className="matrix-legend" aria-hidden="true">
        <span>Row team unlikely to win</span>
        <span className="legend-bar" />
        <span>Row team likely to win</span>
      </div>

      <div className="table-wrap scroll">
        <table className="data-table matrix" onMouseLeave={() => setHover(null)}>
          <thead>
            <tr>
              <th className="matrix-corner">Team</th>
              {top.map((t, j) => (
                <th
                  key={t.Team}
                  className={`matrix-col${hover?.j === j ? ' is-hover' : ''}`}
                  title={t.Team}
                  scope="col"
                >
                  {j + 1}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {top.map((row, i) => (
              <tr key={row.Team}>
                <th scope="row" className={`matrix-row${hover?.i === i ? ' is-hover' : ''}`}>
                  <span className="dim">{i + 1}</span>{' '}
                  <Link to={`/${season}/team/${encodeURIComponent(row.Team)}`}>{row.Team}</Link>
                </th>
                {top.map((col, j) => {
                  if (i === j) return <td key={col.Team} className="matrix-self" />
                  const w = wins(row, col), l = wins(col, row)
                  const p = winProb(row, col)
                  const odds = `The model gives ${row.Team} a ${Math.round(p * 100)}% chance against ${col.Team}`
                  return (
                    <td
                      key={col.Team}
                      className="matrix-cell"
                      style={{ background: cellColor(p) }}
                      title={w + l ? `${odds}. Record this season: ${w}–${l}` : `${odds}. They haven't met this season`}
                      onMouseEnter={() => setHover({ i, j })}
                    >
                      <span className="matrix-p">{Math.round(p * 100)}</span>
                      {w + l > 0 && <span className="matrix-rec">{w}–{l}</span>}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
