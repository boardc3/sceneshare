import { fetchWithTimeout } from './http.js'

// Real assessor parcel geometry (doc 07, rule 3): never an estimated rectangle.
// Public keyless ArcGIS layers, queried by the geocoded point. Add counties here.
const PROVIDERS = [
  {
    match: (a) => a.state === 'CA' && /^Orange County$/i.test(a.county),
    county: 'Orange County',
    url: 'https://www.ocgis.com/arcpub/rest/services/Map_Layers/Parcels/MapServer/0/query',
    apnField: 'ASSESSMENT_NO',
    addressField: 'SITE_ADDRESS',
  },
]

// Shoelace area on a local equirectangular projection — accurate to well under 1%
// at parcel scale, which is what the lot-size reconciliation needs.
export function ringAreaSqft(ring) {
  if (ring.length < 3) return 0
  const lat0 = ring.reduce((s, p) => s + p[0], 0) / ring.length
  const mlat = 111132.92 - 559.82 * Math.cos((2 * lat0 * Math.PI) / 180)
  const mlon = 111412.84 * Math.cos((lat0 * Math.PI) / 180)
  let a = 0
  for (let i = 0; i < ring.length; i++) {
    const [y1, x1] = ring[i]
    const [y2, x2] = ring[(i + 1) % ring.length]
    a += x1 * mlon * (y2 * mlat) - x2 * mlon * (y1 * mlat)
  }
  return Math.abs(a / 2) * 10.7639
}

// Geocoders put the pin on the street frontage or an interpolated point, which is
// often a few metres outside every lot. So: try the exact point first, then widen to
// a small buffer and choose the lot that best matches the address.
const BUFFER_METERS = 20

async function queryParcels(p, addr, buffer) {
  const q = new URLSearchParams({
    geometry: `${addr.lng},${addr.lat}`,
    geometryType: 'esriGeometryPoint',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: `${p.apnField},${p.addressField}`,
    returnGeometry: 'true',
    outSR: '4326',
    f: 'json',
  })
  if (buffer) {
    q.set('distance', String(buffer))
    q.set('units', 'esriSRUnit_Meter')
  }
  const r = await fetchWithTimeout(`${p.url}?${q}`, {}, 12000)
  if (!r.ok) return []
  const d = await r.json()
  return (d.features || []).filter((f) => f?.geometry?.rings?.length)
}

// Best lot among the candidates: the one whose site address starts with the house
// number and street, then the one closest to the pin.
function pickFeature(features, addr, p) {
  if (features.length <= 1) return features[0] || null
  const num = String(addr.streetNumber || '').toLowerCase()
  const word = String(addr.route || '')
    .toLowerCase()
    .split(/\s+/)
    .find((w) => w.length > 2 && !/^(north|south|east|west|street|avenue|drive|road|lane|court|place|boulevard)$/.test(w))
  const dist = (f) => {
    const pts = f.geometry.rings[0]
    const cx = pts.reduce((s, q) => s + q[0], 0) / pts.length
    const cy = pts.reduce((s, q) => s + q[1], 0) / pts.length
    return Math.hypot((cx - addr.lng) * Math.cos((addr.lat * Math.PI) / 180), cy - addr.lat)
  }
  const matches = (f) => {
    const a = String(f.attributes?.[p.addressField] || '').toLowerCase()
    return Boolean(num) && a.startsWith(`${num} `) && (!word || a.includes(word))
  }
  return [...features].sort((x, y) => Number(matches(y)) - Number(matches(x)) || dist(x) - dist(y))[0]
}

export async function parcelFor(addr) {
  const p = PROVIDERS.find((x) => x.match(addr))
  if (!p) return null
  try {
    let features = await queryParcels(p, addr, 0)
    if (!features.length) features = await queryParcels(p, addr, BUFFER_METERS)
    const f = pickFeature(features, addr, p)
    if (!f) return null
    // Esri rings are [x=lng, y=lat]; stored as [lat, lng] (PropertyMap flips them for Mapbox).
    const rings = f.geometry.rings.map((ring) => ring.map(([x, y]) => [y, x]))
    const areaSqft = Math.round(rings.reduce((s, ring) => s + ringAreaSqft(ring), 0))
    return {
      county: p.county,
      apn: f.attributes?.[p.apnField] || null,
      siteAddress: f.attributes?.[p.addressField] || null,
      rings,
      areaSqft,
      source: `${p.county} assessor GIS`,
    }
  } catch {
    return null
  }
}

// Redraw a home from the lots the owner names (APNs), e.g. where the geocoded pin picked
// the wrong lot or the house sits on several. Each lot stays its own polygon in `parts`
// so the lot lines between them show; `rings` holds all of them for older readers.
export const APN_FORMAT = /^\d{3}-\d{3}-\d{2}$/

export async function parcelByApns(addr, apns) {
  const p = PROVIDERS.find((x) => x.match(addr))
  if (!p) return null
  const list = [...new Set((apns || []).map((a) => String(a).trim()))].filter((a) => APN_FORMAT.test(a)).slice(0, 12)
  if (!list.length) return null
  const q = new URLSearchParams({
    where: `${p.apnField} in (${list.map((a) => `'${a}'`).join(',')})`,
    outFields: `${p.apnField},${p.addressField}`,
    returnGeometry: 'true',
    outSR: '4326',
    f: 'json',
  })
  const r = await fetchWithTimeout(`${p.url}?${q}`, {}, 12000)
  if (!r.ok) return null
  const d = await r.json()
  const feats = (d.features || []).filter((f) => f?.geometry?.rings?.length)
  if (!feats.length) return null
  // Keep the order the owner gave; Esri rings are [x=lng, y=lat], stored as [lat, lng].
  feats.sort((a, b) => list.indexOf(a.attributes?.[p.apnField]) - list.indexOf(b.attributes?.[p.apnField]))
  const parts = feats.map((f) => f.geometry.rings.map((ring) => ring.map(([x, y]) => [y, x])))
  const areaSqft = Math.round(parts.reduce((s, rings) => s + rings.reduce((t, ring) => t + ringAreaSqft(ring), 0), 0))
  return {
    county: p.county,
    apn: feats.map((f) => f.attributes?.[p.apnField]).join(', '),
    apns: feats.map((f) => f.attributes?.[p.apnField]),
    missing: list.filter((a) => !feats.some((f) => f.attributes?.[p.apnField] === a)),
    siteAddress: feats[0].attributes?.[p.addressField] || null,
    rings: parts.flat(),
    parts,
    areaSqft,
    source: `${p.county} assessor GIS (lots chosen by the owner)`,
  }
}
