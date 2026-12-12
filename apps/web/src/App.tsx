import { useState, useEffect, useMemo, useRef } from 'react'
import { ComposableMap, Geographies, Geography, Marker, ZoomableGroup, useZoomPanContext } from 'react-simple-maps'
import { geoConicConformal } from 'd3-geo'
import { CityAutocomplete, type CityOption } from './CityAutocomplete'
import { WinModal, type AnswerPlace, type PlayerStats } from './WinModal'
import { MapleLeaf } from './MapleLeaf'
import { LanguagePicker } from './LanguagePicker'
import { HowTo } from './HowTo'
import { GitHubLink } from './GitHubLink'
import { useLang } from './i18n/LanguageContext'
import { normalize } from './search'
import { puzzleNumber } from './puzzle'
import type { Dict } from './i18n/translations'
import { MAX_GUESSES } from '@maple/types'
import './App.css'

// The target city, revealed once the game is over.
interface Answer {
  name: string
  province: string
  latitude: number
  longitude: number
}

// How far double-click / wheel zoom can go. High enough that a cluster of
// guesses only 15-30 km apart spreads out into distinct, clickable pins.
const MAX_ZOOM = 40

interface GuessResult {
  city: string
  correct: boolean
  distanceKm: number
  direction: string
  provinceMatch: boolean
  province: string
  provinceDistance: number
  populationHint: 'larger' | 'smaller' | 'equal'
  latitude: number
  longitude: number
}

// Fill colour for a province given how many provinces away it is from the target.
function provinceFill(dist: number | undefined): string {
  if (dist === undefined) return '#dfe6e9' // not yet implicated — neutral land
  if (dist === 0) return '#800026'
  if (dist === 1) return '#E31A1C'
  if (dist === 2) return '#FED976'
  return '#FFEDA0'
}

// The wordmark. "Maple" is a brand name, so it isn't translated — it lives here
// rather than in the dictionaries. The trailing "le" is tinted the same red as
// the leaf in MapleLeaf, so the two halves of the logo match.
function Wordmark() {
  return (
    <span className="wordmark">
      Map<span className="wordmark-accent">le</span>
    </span>
  )
}

// The API reports expected failures with a stable `code`; the message beside it
// is English and meant for logs. Translate the code and fall back to a generic
// line, so an unrecognised or missing code never surfaces raw server text.
function apiErrorMessage(code: string | undefined, t: Dict): string {
  switch (code) {
    case 'SESSION_NOT_FOUND': return t.errSessionNotFound
    case 'SESSION_COMPLETED': return t.errSessionCompleted
    case 'NO_GUESSES_REMAINING': return t.errNoGuesses
    case 'CITY_NOT_FOUND': return t.errCityNotFound
    case 'RATE_LIMITED': return t.errRateLimited
    case 'PLAYER_NOT_FOUND': return t.errPlayerNotFound
    case 'INVALID_REQUEST': return t.errInvalidRequest
    default: return t.errGeneric
  }
}

// Two-letter codes for the guess table — full province names are too wide for
// the guess pane, which is only ~38% of the viewport.
const PROVINCE_ABBR: Record<string, string> = {
  Alberta: 'AB',
  'British Columbia': 'BC',
  Manitoba: 'MB',
  'New Brunswick': 'NB',
  'Newfoundland and Labrador': 'NL',
  'Northwest Territories': 'NT',
  'Nova Scotia': 'NS',
  Nunavut: 'NU',
  Ontario: 'ON',
  'Prince Edward Island': 'PE',
  Quebec: 'QC',
  Saskatchewan: 'SK',
  Yukon: 'YT',
}

// Plain arrow glyphs rather than emoji: they inherit the row's text colour and
// weight, so the column reads as typography instead of stickers. (The share
// grid still uses emoji — see DIRECTION_EMOJI in WinModal — because that text
// gets pasted somewhere with no styling of ours.)
const DIRECTION_ARROW: Record<string, string> = {
  N: '↑', NE: '↗', E: '→', SE: '↘',
  S: '↓', SW: '↙', W: '←', NW: '↖',
}

// Heat bucket for a guess, used to tint the distance pill. Thresholds match the
// share grid's proximity squares so the two tell the same story.
function proximityClass(distanceKm: number): string {
  if (distanceKm <= 150) return 'prox-hot'
  if (distanceKm <= 750) return 'prox-warm'
  if (distanceKm <= 2000) return 'prox-cool'
  return 'prox-cold'
}

const LEGEND_ITEMS: { color: string; key: 'legendSame' | 'legend1' | 'legend2' | 'legend3plus' }[] = [
  { color: '#800026', key: 'legendSame' },
  { color: '#E31A1C', key: 'legend1' },
  { color: '#FED976', key: 'legend2' },
  { color: '#FFEDA0', key: 'legend3plus' },
]

function MapLegend() {
  const { t } = useLang()
  return (
    <div className="map-legend">
      <strong>{t.legendTitle}</strong>
      {LEGEND_ITEMS.map(({ color, key }) => (
        <div className="legend-row" key={key}>
          <span className="legend-swatch" style={{ background: color }} />
          {t[key]}
        </div>
      ))}
    </div>
  )
}

// Provinces + guess pins, rendered inside <ZoomableGroup>. The group applies an
// SVG transform that scales everything by the current zoom `k`, so we divide all
// stroke widths and pin radii by `k` to keep them a constant size on screen —
// that's what lets a tight cluster of guesses stay readable as you zoom in.
function MapContent({
  provincesGeoJSON,
  provinceDistances,
  guesses,
  answer,
}: {
  provincesGeoJSON: object
  provinceDistances: Record<string, number>
  guesses: GuessResult[]
  answer: Answer | null
}) {
  const { k } = useZoomPanContext()
  const [hovered, setHovered] = useState<number | null>(null)
  return (
    <>
      <Geographies geography={provincesGeoJSON as never}>
        {({ geographies }) =>
          geographies.map((geo) => {
            const name: string = geo.properties.name
            const dist = provinceDistances[name]
            return (
              <Geography
                key={geo.rsmKey}
                geography={geo}
                fill={provinceFill(dist)}
                stroke="#5c6b73"
                strokeWidth={0.5 / k}
                style={{
                  default: { outline: 'none' },
                  hover: { fill: '#34495e', stroke: '#2c3e50', strokeWidth: 1 / k, outline: 'none' },
                  pressed: { outline: 'none' },
                }}
              >
                <title>{name}</title>
              </Geography>
            )
          })
        }
      </Geographies>
      {guesses.map((g, i) => (
        <Marker key={i} coordinates={[g.longitude, g.latitude]}>
          <circle
            r={(g.correct ? 6 : 4) / k}
            fill={g.correct ? '#f1c40f' : '#111'}
            stroke="#fff"
            strokeWidth={1.5 / k}
            style={{ cursor: 'pointer' }}
            onMouseEnter={() => setHovered(i)}
            onMouseLeave={() => setHovered((h) => (h === i ? null : h))}
          />
        </Marker>
      ))}
      {/* Hovered pin drawn on top of the whole cluster so its label is never
          occluded by neighbouring pins — the case that matters most when zoomed
          into a dense group. Counter-scaled, with a white halo (paint-order:
          stroke) so the city name stays legible over any map colour. */}
      {hovered !== null && guesses[hovered] && (
        <Marker coordinates={[guesses[hovered].longitude, guesses[hovered].latitude]}>
          <circle
            r={((guesses[hovered].correct ? 6 : 4) * 1.4) / k}
            fill={guesses[hovered].correct ? '#f1c40f' : '#111'}
            stroke="#fff"
            strokeWidth={1.5 / k}
            style={{ pointerEvents: 'none' }}
          />
          <text
            x={10 / k}
            dominantBaseline="middle"
            fontSize={12 / k}
            fontWeight={700}
            fill="#111"
            stroke="#fff"
            strokeWidth={3 / k}
            paintOrder="stroke"
            style={{ pointerEvents: 'none' }}
          >
            {guesses[hovered].city}
          </text>
        </Marker>
      )}
      {/* Reveal the answer's location when the game was lost. Gold star so it
          reads as "the target", distinct from the black guess pins. */}
      {answer && (
        <Marker coordinates={[answer.longitude, answer.latitude]}>
          <circle r={7 / k} fill="#f1c40f" stroke="#fff" strokeWidth={1.5 / k} />
          <text
            x={11 / k}
            dominantBaseline="middle"
            fontSize={12 / k}
            fontWeight={700}
            fill="#b7791f"
            stroke="#fff"
            strokeWidth={3 / k}
            paintOrder="stroke"
            style={{ pointerEvents: 'none' }}
          >
            {answer.name}
          </text>
        </Marker>
      )}
    </>
  )
}

// Measure an element's content box; used to fit the projection to the viewport.
function useElementSize() {
  const ref = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      setSize({ w: Math.round(width), h: Math.round(height) })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, size] as const
}

const PLAYER_KEY = 'maple-playerId'

// localStorage throws in some privacy modes. Without it the player still gets
// a game, just not one that survives a reload.
function readPlayerId(): string | null {
  try {
    return localStorage.getItem(PLAYER_KEY)
  } catch {
    return null
  }
}

function storePlayerId(id: string | null) {
  try {
    if (id) localStorage.setItem(PLAYER_KEY, id)
    else localStorage.removeItem(PLAYER_KEY)
  } catch {
    // Not persisted; see readPlayerId.
  }
}

/** A failed API call during start-up, carrying the server's error `code`. */
class StartError extends Error {
  readonly code: string | undefined
  readonly step: 'player' | 'session'

  constructor(code: string | undefined, step: 'player' | 'session') {
    super(`${step} failed: ${code ?? 'no code'}`)
    this.code = code
    this.step = step
  }
}

async function postJson(url: string, body?: object) {
  const res = await fetch(url, {
    method: 'POST',
    ...(body && {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  })
  const data = await res.json().catch(() => ({}))
  return { ok: res.ok, data }
}

// /api/player is limited to a few new players per network per hour, so this
// can fail on a busy shared network. It used to store whatever came back,
// which on a 429 was the string "undefined": every such browser then played
// as one shared player. Only a real id is ever stored now.
async function mintPlayerId(): Promise<string> {
  const { ok, data } = await postJson('/api/player')
  if (!ok || typeof data.playerId !== 'string') throw new StartError(data.code, 'player')
  storePlayerId(data.playerId)
  return data.playerId
}

async function startSession() {
  const stored = readPlayerId()
  let { ok, data } = await postJson('/api/session', { playerId: stored ?? await mintPlayerId() })

  // The server no longer adopts ids it did not issue: a stored id it does not
  // know, or one it rejects outright (such as that "undefined"), is replaced
  // by a fresh player rather than leaving this browser stuck.
  if (!ok && stored && (data.code === 'PLAYER_NOT_FOUND' || data.code === 'INVALID_REQUEST')) {
    storePlayerId(null)
    ;({ ok, data } = await postJson('/api/session', { playerId: await mintPlayerId() }))
  }

  if (!ok) throw new StartError(data.code, 'session')
  return data
}

function startErrorMessage(err: unknown, t: Dict): string {
  if (err instanceof StartError) {
    if (err.code === 'RATE_LIMITED') return err.step === 'player' ? t.errTooManyPlayers : t.errRateLimited
    if (err.code === 'PLAYER_NOT_FOUND' || err.code === 'INVALID_REQUEST') return apiErrorMessage(err.code, t)
  }
  return t.errFailedSession
}

function App() {
  const { t, lang } = useLang()
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [cities, setCities] = useState<CityOption[]>([])
  const [guesses, setGuesses] = useState<GuessResult[]>([])
  // Held as a lookup rather than a string, so a message already on screen
  // follows a language switch instead of staying in the old language.
  const [error, setError] = useState<((t: Dict) => string) | null>(null)
  const [gameOver, setGameOver] = useState(false)
  const [won, setWon] = useState(false)
  const [answer, setAnswer] = useState<Answer | null>(null)
  const [stats, setStats] = useState<PlayerStats | null>(null)
  const [puzzleDate, setPuzzleDate] = useState<string | null>(null)
  const [showModal, setShowModal] = useState(false)
  const [loading, setLoading] = useState(true)
  const [provincesGeoJSON, setProvincesGeoJSON] = useState<object | null>(null)
  // Map viewport, driven by double-click / wheel / drag. `center` is the geo
  // coordinate at the middle of the pane; null until the projection is ready.
  const [zoom, setZoom] = useState(1)
  const [center, setCenter] = useState<[number, number] | null>(null)
  const homeCenter = useRef<[number, number] | null>(null)
  const [mapRef, mapSize] = useElementSize()

  useEffect(() => {
    fetch('/canada-provinces.geojson').then(r => r.json()).then(setProvincesGeoJSON)
  }, [])

  // Full list of guessable cities, for the autocomplete dropdown.
  useEffect(() => {
    fetch('/api/cities')
      .then(r => r.json())
      .then((data: CityOption[]) => setCities(data))
      .catch(() => setCities([]))
  }, [])

  // Normalized names already guessed, so the dropdown can flag repeats.
  const guessedNames = useMemo(
    () => new Set(guesses.map(g => normalize(g.city))),
    [guesses],
  )

  // Fall back to a sensible size until the ResizeObserver reports the real one,
  // so the map renders immediately rather than waiting on measurement.
  const mapW = mapSize.w || 800
  const mapH = mapSize.h || 600

  // Lambert conformal conic (the standard Canada projection), fit to the whole
  // country. Zooming into a region is handled on top of this by <ZoomableGroup>
  // (SVG transform), not by re-fitting the projection.
  const projection = useMemo(() => {
    if (!provincesGeoJSON) return null
    const pad = 12
    return geoConicConformal()
      .parallels([49, 77])
      .rotate([96, 0])
      .fitExtent(
        [[pad, pad], [mapW - pad, mapH - pad]],
        provincesGeoJSON as never,
      )
  }, [provincesGeoJSON, mapW, mapH])

  // Once the projection exists, seed the viewport centre from the pane's middle
  // pixel so that zoom=1 is the untransformed all-Canada view (no initial jump).
  // invert(middle) is essentially size-independent, so this stays valid across
  // resizes without recomputing.
  useEffect(() => {
    if (projection && !center) {
      const home = projection.invert?.([mapW / 2, mapH / 2]) as [number, number] | undefined
      if (home) {
        homeCenter.current = home
        setCenter(home)
      }
    }
  }, [projection, center, mapW, mapH])

  function resetView() {
    setZoom(1)
    if (homeCenter.current) setCenter(homeCenter.current)
  }

  // Best (lowest) provinceDistance seen per province name
  const provinceDistances = useMemo(() => {
    const result: Record<string, number> = {}
    for (const g of guesses) {
      const prev = result[g.province]
      if (prev === undefined || g.provinceDistance < prev) {
        result[g.province] = g.provinceDistance
      }
    }
    return result
  }, [guesses])

  useEffect(() => {
    async function init() {
      try {
        const data = await startSession()

        setSessionId(data.sessionId)
        setPuzzleDate(data.puzzleDate)
        if (data.stats) setStats(data.stats)

        if (data.guesses && data.guesses.length > 0) {
          setGuesses(data.guesses)
        }

        // Game already finished today: restore win/loss + the revealed answer,
        // but don't pop the modal automatically on a reload.
        if (data.completed) {
          setGameOver(true)
          setWon(data.won)
          setAnswer(data.answer ?? null)
        }
      } catch (err) {
        setError(() => (t: Dict) => startErrorMessage(err, t))
      } finally {
        setLoading(false)
      }
    }
    init()
  }, [])

  async function submitGuess(guess: { cityId?: number; cityName: string }) {
    if (!guess.cityName.trim() || !sessionId || gameOver) return

    setLoading(true)
    setError(null)

    try {
      const res = await fetch('/api/guess', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, cityId: guess.cityId, city: guess.cityName.trim() }),
      })

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        setError(() => (t: Dict) => apiErrorMessage(err.code, t))
        return
      }

      // The response carries the canonical city name, so the guess list shows
      // the real spelling (e.g. "Montréal") rather than whatever was typed.
      const data = await res.json()
      const entry: GuessResult = data
      setGuesses(prev => [...prev, entry])

      if (data.gameOver) {
        if (data.stats) setStats(data.stats)
        setWon(data.won)
        setAnswer(data.answer ?? null)
        setGameOver(true)
        setShowModal(true)
      }
    } catch {
      setError(() => (t: Dict) => t.errNetwork)
    } finally {
      setLoading(false)
    }
  }

  if (loading && !sessionId) {
    return (
      <div className="app">
        <header className="app-header">
          <h1 className="app-title"><MapleLeaf size={30} /> <Wordmark /></h1>
          <div className="header-controls">
            <LanguagePicker />
            <HowTo />
            <GitHubLink />
          </div>
        </header>
        <p>{t.loading}</p>
      </div>
    )
  }

  const dayNumber = puzzleNumber(puzzleDate)
  // The revealed target, for both the modal copy and the Native-Land deep link.
  // The server sends `answer` once the game is over; on a win we can also
  // recover it from the winning guess, which carries the same city and coords.
  const winningGuess = guesses.find(g => g.correct)
  const answerPlace: AnswerPlace | null =
    answer ??
    (winningGuess
      ? {
          name: winningGuess.city,
          province: winningGuess.province,
          latitude: winningGuess.latitude,
          longitude: winningGuess.longitude,
        }
      : null)
  const answerCity = answerPlace?.name ?? ''
  const guessesLeft = MAX_GUESSES - guesses.length

  return (
    <div className="app">
      <header className="app-header">
        <h1 className="app-title"><MapleLeaf size={30} /> <Wordmark /></h1>
        <div className="header-controls">
          <LanguagePicker />
          <HowTo />
          <GitHubLink />
        </div>
      </header>

      {gameOver && (
        <button
          type="button"
          className={`compact-status result-reopen ${won ? 'success' : 'defeat'}`}
          onClick={() => setShowModal(true)}
        >
          {won ? t.solvedBanner(guesses.length) : t.outOfGuessesBanner}
        </button>
      )}

      {!gameOver && (
        <>
          <CityAutocomplete
            cities={cities}
            guessedNames={guessedNames}
            // No session means nowhere to send a guess: say so (the error
            // below) rather than offer an input that silently does nothing.
            disabled={loading || !sessionId}
            onSubmit={submitGuess}
          />
          <p className="guesses-left">
            {t.guessesLeft(guessesLeft, MAX_GUESSES)}
          </p>
        </>
      )}

      {showModal && (
        <WinModal
          onClose={() => setShowModal(false)}
          won={won}
          city={answerCity}
          place={answerPlace}
          guessCount={guesses.length}
          puzzleNumber={dayNumber}
          stats={stats}
          guesses={guesses}
        />
      )}

      {error && <p className="error">{error(t)}</p>}

      <div className="game-body">
      <div className="map-container" ref={mapRef}>
        {projection && center && (
          <ComposableMap
            projection={projection as never}
            width={mapW}
            height={mapH}
            style={{ width: '100%', height: '100%' }}
          >
            <ZoomableGroup
              zoom={zoom}
              center={center}
              minZoom={1}
              maxZoom={MAX_ZOOM}
              // Double-click / wheel / drag are handled internally; mirror the
              // resulting viewport back into state so it survives re-renders and
              // the reset button knows where we are.
              onMoveEnd={(pos) => {
                setZoom(pos.zoom)
                setCenter(pos.coordinates)
              }}
            >
              <MapContent
                provincesGeoJSON={provincesGeoJSON as object}
                provinceDistances={provinceDistances}
                guesses={guesses}
                answer={gameOver && !won ? answer : null}
              />
            </ZoomableGroup>
          </ComposableMap>
        )}
        {zoom > 1.01 && (
          <button type="button" className="map-back" onClick={resetView}>
            {t.mapBack}
          </button>
        )}
        <p className="map-hint">{t.mapHint}</p>
        <MapLegend />
      </div>

      <div className="guess-pane">
      {guesses.length > 0 ? (
        <table className="guess-table">
          <thead>
            <tr>
              <th className="col-num">{t.thNum}</th>
              <th className="col-city">{t.thCity}</th>
              <th>{t.thProvince}</th>
              <th>{t.thDistance}</th>
              <th>{t.thDirection}</th>
              <th>{t.thPopulation}</th>
            </tr>
          </thead>
          <tbody>
            {guesses.map((g, i) => (
              <tr key={i} className={g.correct ? 'correct-row' : ''}>
                <td className="col-num">{i + 1}</td>
                <td className="col-city">{g.city}</td>
                <td>
                  {/* The dot reuses the map's province-distance palette, so the
                      table and the map agree at a glance. */}
                  <span className="prov-tag">
                    <span
                      className="prov-dot"
                      style={{ background: provinceFill(g.provinceDistance) }}
                    />
                    {PROVINCE_ABBR[g.province] ?? g.province}
                  </span>
                </td>
                <td>
                  <span className={`dist-pill ${g.correct ? 'prox-found' : proximityClass(g.distanceKm)}`}>
                    {g.distanceKm.toLocaleString(lang)} km
                  </span>
                </td>
                <td className="col-dir">
                  {g.correct ? '·' : DIRECTION_ARROW[g.direction] ?? g.direction}
                </td>
                <td className="col-pop">
                  {g.correct ? (
                    '·'
                  ) : g.populationHint === 'equal' ? (
                    '='
                  ) : (
                    <>
                      <span className="pop-arrow">
                        {g.populationHint === 'larger' ? '▲' : '▼'}
                      </span>{' '}
                      {g.populationHint === 'larger' ? t.popLarger : t.popSmaller}
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="guess-empty">{t.guessesEmpty}</p>
      )}
      </div>
      </div>
    </div>
  )
}

export default App
