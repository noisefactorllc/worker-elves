// Pure-JS ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1-10).
// Produces an inline SVG with a 4-module quiet zone, zero external dependencies, and zero data: URIs.

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0)
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
}

const gfMul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0)

function rsGenerator(degree) {
  let poly = new Uint8Array([1])
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1)
    const root = EXP[i]
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j]
      next[j + 1] ^= gfMul(poly[j], root)
    }
    poly = next
  }
  return poly
}

function rsRemainder(data, ecCount) {
  const gen = rsGenerator(ecCount)
  const rem = new Uint8Array(ecCount)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecCount - 1] = 0
    if (factor) {
      for (let j = 0; j < ecCount; j++) rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

// ISO/IEC 18004 Table 9 parameters for Error Correction Level M (Versions 1-10):
// [ecPerBlock, [[blockCount, dataCodewords], ...], alignmentCenters]
const VERSIONS_M = [
  null,
  [10, [[1, 16]], []],
  [16, [[1, 28]], [6, 18]],
  [26, [[1, 44]], [6, 22]],
  [18, [[2, 32]], [6, 26]],
  [24, [[2, 43]], [6, 30]],
  [16, [[4, 27]], [6, 34]],
  [18, [[4, 31]], [6, 22, 38]],
  [22, [[2, 38], [2, 39]], [6, 24, 42]],
  [22, [[3, 36], [2, 37]], [6, 26, 46]],
  [26, [[4, 43], [1, 44]], [6, 28, 50]],
]

const MASK_FN = [
  (r, c) => ((r + c) & 1) === 0,
  (r) => (r & 1) === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (((r >> 1) + Math.floor(c / 3)) & 1) === 0,
  (r, c) => ((r * c) & 1) + ((r * c) % 3) === 0,
  (r, c) => ((((r * c) & 1) + ((r * c) % 3)) & 1) === 0,
  (r, c) => ((((r + c) & 1) + ((r * c) % 3)) & 1) === 0,
]

function totalDataCodewords(version) {
  return VERSIONS_M[version][1].reduce((sum, [count, words]) => sum + count * words, 0)
}

function chooseVersion(byteLength) {
  for (let v = 1; v < VERSIONS_M.length; v++) {
    const countBits = v <= 9 ? 8 : 16
    const capacityBits = totalDataCodewords(v) * 8
    if (4 + countBits + byteLength * 8 <= capacityBits) return v
  }
  throw new RangeError('Input exceeds QR Version 10-M capacity.')
}

function encodeDataCodewords(bytes, version) {
  const totalBytes = totalDataCodewords(version)
  const bits = []
  const pushBits = (value, width) => {
    for (let i = width - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  // Mode 0100 = Byte mode.
  pushBits(0b0100, 4)
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const byte of bytes) pushBits(byte, 8)
  const capBits = totalBytes * 8
  const term = Math.min(4, capBits - bits.length)
  for (let i = 0; i < term; i++) bits.push(0)
  while (bits.length & 7) bits.push(0)
  const out = new Uint8Array(totalBytes)
  let pos = 0
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i + k]
    out[pos++] = b
  }
  let pad = 0
  while (pos < totalBytes) {
    out[pos++] = pad ? 0x11 : 0xec
    pad ^= 1
  }
  return out
}

function interleaveBlocks(dataCodewords, version) {
  const [ecPerBlock, groups] = VERSIONS_M[version]
  const dataBlocks = []
  const ecBlocks = []
  let offset = 0
  let maxDataLen = 0
  for (const [count, words] of groups) {
    for (let i = 0; i < count; i++) {
      const slice = dataCodewords.subarray(offset, offset + words)
      offset += words
      dataBlocks.push(slice)
      ecBlocks.push(rsRemainder(slice, ecPerBlock))
      if (words > maxDataLen) maxDataLen = words
    }
  }
  const result = new Uint8Array(dataCodewords.length + dataBlocks.length * ecPerBlock)
  let pos = 0
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) if (i < block.length) result[pos++] = block[i]
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) result[pos++] = block[i]
  }
  return result
}

export function formatInfoBits(mask) {
  // EC Level M indicator is 00 (2 bits).
  const data = mask & 7
  let rem = data << 10
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i
  }
  return ((data << 10) | rem) ^ 0x5412
}

export function versionInfoBits(version) {
  let rem = version << 12
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i
  }
  return (version << 12) | rem
}

function buildBaseMatrix(version) {
  const size = 17 + version * 4
  const modules = new Uint8Array(size * size)
  const isFunction = new Uint8Array(size * size)
  const setFn = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return
    const idx = r * size + c
    modules[idx] = dark ? 1 : 0
    isFunction[idx] = 1
  }

  // Finder patterns + 1-module white separators.
  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFn(top + dr, left + dc, inside && (dist === 0 || dist === 1 || dist === 3))
      }
    }
  }
  placeFinder(0, 0)
  placeFinder(0, size - 7)
  placeFinder(size - 7, 0)

  // Timing patterns (row 6, col 6).
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, (i & 1) === 0)
    setFn(i, 6, (i & 1) === 0)
  }

  // Alignment patterns.
  const centers = VERSIONS_M[version][2]
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue
      const cr = centers[i], cc = centers[j]
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc))
          setFn(cr + dr, cc + dc, dist === 0 || dist === 2)
        }
      }
    }
  }

  // Reserve format info strips + fixed dark module.
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, false)
  for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, false)
  setFn(4 * version + 9, 8, true)

  // Version info blocks (Versions 7-10).
  if (version >= 7) {
    const bits = versionInfoBits(version)
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((bits >>> i) & 1)
      const r = Math.floor(i / 3)
      const c = size - 11 + (i % 3)
      setFn(r, c, dark)
      setFn(c, r, dark)
    }
  }

  return { size, modules, isFunction }
}

function writeFormat(modules, size, mask) {
  const bits = formatInfoBits(mask)
  const bit = i => (bits >>> i) & 1
  // Top-left copy (LSB at (8,0)..(8,5), (8,7), (8,8), (7,8), (5,8)..(0,8)).
  const tl = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  for (let i = 0; i < 15; i++) {
    const v = bit(14 - i)
    modules[tl[i][0] * size + tl[i][1]] = v
  }
  // Bottom-left + top-right copy.
  for (let i = 0; i < 7; i++) modules[(size - 1 - i) * size + 8] = bit(14 - i)
  for (let i = 7; i < 15; i++) modules[8 * size + (size - 15 + i)] = bit(14 - i)
}

function placeCodewords(modules, isFunction, size, codewords) {
  let bitIndex = 0
  const totalBits = codewords.length * 8
  let upward = true
  for (let col = size - 1; col >= 1; col -= 2) {
    if (col === 6) col--
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc
        const idx = r * size + c
        if (isFunction[idx]) continue
        const bit = bitIndex < totalBits ? (codewords[bitIndex >> 3] >>> (7 - (bitIndex & 7))) & 1 : 0
        modules[idx] = bit
        bitIndex++
      }
    }
    upward = !upward
  }
}

function penaltyScore(modules, size) {
  let penalty = 0
  // N1: adjacent same-color modules in rows and columns.
  for (let r = 0; r < size; r++) {
    let runColor = -1, runLen = 0
    for (let c = 0; c < size; c++) {
      const v = modules[r * size + c]
      if (v === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = v
        runLen = 1
      }
    }
  }
  for (let c = 0; c < size; c++) {
    let runColor = -1, runLen = 0
    for (let r = 0; r < size; r++) {
      const v = modules[r * size + c]
      if (v === runColor) {
        runLen++
        if (runLen === 5) penalty += 3
        else if (runLen > 5) penalty += 1
      } else {
        runColor = v
        runLen = 1
      }
    }
  }
  // N2: 2x2 same-color blocks.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c]
      if (v === modules[r * size + c + 1] && v === modules[(r + 1) * size + c] && v === modules[(r + 1) * size + c + 1]) {
        penalty += 3
      }
    }
  }
  // N3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side (11-module window).
  const checkN3 = (get) => {
    for (let i = 0; i <= size - 11; i++) {
      let bits = 0
      for (let k = 0; k < 11; k++) bits = (bits << 1) | get(i + k)
      if (bits === 0b10111010000 || bits === 0b00001011101) penalty += 40
    }
  }
  for (let r = 0; r < size; r++) checkN3(c => modules[r * size + c])
  for (let c = 0; c < size; c++) checkN3(r => modules[r * size + c])
  // N4: dark module balance around 50%.
  let dark = 0
  for (let i = 0; i < modules.length; i++) dark += modules[i]
  const k = Math.floor(Math.abs(dark * 20 - modules.length * 10) / modules.length)
  penalty += k * 10
  return penalty
}

export function encodeQr(text) {
  if (typeof text !== 'string' || !text.length) throw new TypeError('QR input must be a non-empty string.')
  const bytes = new TextEncoder().encode(text)
  const version = chooseVersion(bytes.length)
  const data = encodeDataCodewords(bytes, version)
  const codewords = interleaveBlocks(data, version)
  const { size, modules: base, isFunction } = buildBaseMatrix(version)
  placeCodewords(base, isFunction, size, codewords)

  let bestMask = 0
  let bestScore = Infinity
  let bestModules = null
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(base)
    const fn = MASK_FN[mask]
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const idx = r * size + c
        if (!isFunction[idx] && fn(r, c)) candidate[idx] ^= 1
      }
    }
    writeFormat(candidate, size, mask)
    const score = penaltyScore(candidate, size)
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
      bestModules = candidate
    }
  }
  return { version, size, mask: bestMask, modules: bestModules }
}

const escapeAttr = value => String(value ?? '').replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

export function qrSvg(text, label = 'QR code') {
  const { size, modules } = encodeQr(text)
  const quiet = 4
  const total = size + quiet * 2
  const parts = []
  for (let r = 0; r < size; r++) {
    let c = 0
    while (c < size) {
      while (c < size && !modules[r * size + c]) c++
      if (c >= size) break
      const start = c
      while (c < size && modules[r * size + c]) c++
      const len = c - start
      parts.push(`M${start + quiet} ${r + quiet}h${len}v1h-${len}z`)
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${escapeAttr(label)}" viewBox="0 0 ${total} ${total}" stroke="none" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="#000000" d="${parts.join('')}"/></svg>`
}
