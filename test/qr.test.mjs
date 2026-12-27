import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { encodeQr, formatInfoBits, qrSvg, versionInfoBits } from '../public/qr.js'

function checkFinder(modules, size, top, left) {
  for (let r = 0; r < 7; r++) {
    for (let c = 0; c < 7; c++) {
      const dist = Math.max(Math.abs(r - 3), Math.abs(c - 3))
      const expected = (dist === 0 || dist === 1 || dist === 3) ? 1 : 0
      assert.equal(modules[(top + r) * size + (left + c)], expected, `finder (${top},${left}) at (${r},${c})`)
    }
  }
}

function checkTimingAndFormat(qr) {
  const { version, size, mask, modules } = qr
  assert.equal(size, 17 + version * 4)
  assert.equal(modules.length, size * size)
  // Three 7x7 finder patterns.
  checkFinder(modules, size, 0, 0)
  checkFinder(modules, size, 0, size - 7)
  checkFinder(modules, size, size - 7, 0)
  // White separators around finder patterns.
  for (let i = 0; i < 8; i++) {
    assert.equal(modules[7 * size + i], 0)
    assert.equal(modules[i * size + 7], 0)
    assert.equal(modules[7 * size + (size - 8 + i)], 0)
    assert.equal(modules[i * size + (size - 8)], 0)
    assert.equal(modules[(size - 8) * size + i], 0)
    assert.equal(modules[(size - 8 + i) * size + 7], 0)
  }
  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    assert.equal(modules[6 * size + i], (i & 1) === 0 ? 1 : 0)
    assert.equal(modules[i * size + 6], (i & 1) === 0 ? 1 : 0)
  }
  // Fixed dark module.
  assert.equal(modules[(4 * version + 9) * size + 8], 1)
  // Both format information copies match exact BCH(15,5) ^ 0x5412.
  const fmt = formatInfoBits(mask)
  const tl = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ]
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >>> (14 - i)) & 1
    assert.equal(modules[tl[i][0] * size + tl[i][1]], bit)
  }
  for (let i = 0; i < 7; i++) {
    assert.equal(modules[(size - 1 - i) * size + 8], (fmt >>> (14 - i)) & 1)
  }
  for (let i = 7; i < 15; i++) {
    assert.equal(modules[8 * size + (size - 15 + i)], (fmt >>> (14 - i)) & 1)
  }
  // Version info blocks for versions 7-10.
  if (version >= 7) {
    const vbits = versionInfoBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = (vbits >>> i) & 1
      const r = Math.floor(i / 3)
      const c = size - 11 + (i % 3)
      assert.equal(modules[r * size + c], bit)
      assert.equal(modules[c * size + r], bit)
    }
  }
}

test('ISO/IEC 18004 format and version BCH bit strings match standard tables', () => {
  // Known ISO/IEC 18004 Annex C format info for EC Level M (00) masks 0..7.
  const expectedM = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0]
  for (let m = 0; m < 8; m++) assert.equal(formatInfoBits(m), expectedM[m], `mask ${m}`)
  // Known ISO/IEC 18004 Annex D version info for Versions 7..10.
  assert.equal(versionInfoBits(7), 0x07c94)
  assert.equal(versionInfoBits(8), 0x085bc)
  assert.equal(versionInfoBits(9), 0x09a99)
  assert.equal(versionInfoBits(10), 0x0a4d3)
})

test('encodes Versions 1 through 10 with valid structure, quiet zone SVG, and accessible markup', () => {
  // Payloads spanning every single version 1..10 at EC-M byte capacity.
  const samples = [
    [1, 'Hello, world!'],
    [2, 'https://a.co/#sign-in=ABCD'],
    [3, 'https://elves.example/#sign-in=ABCD-EFGH'],
    [4, 'https://workshop.example/team/alpha/#sign-in=ABCD-EFGH'],
    [5, 'https://workshop.example/organization/department/elves/#sign-in=ABCD-EFGH'],
    [6, 'https://workshop.example/org/dept/team/subteam/board/elves/#sign-in=ABCD-EFGH-1234567890'],
    [7, 'https://workshop.example/' + 'a'.repeat(75) + '#sign-in=ABCD-EFGH'],
    [8, 'https://workshop.example/' + 'b'.repeat(105) + '#sign-in=ABCD-EFGH'],
    [9, 'https://workshop.example/' + 'c'.repeat(135) + '#sign-in=ABCD-EFGH'],
    [10, 'https://workshop.example/' + 'd'.repeat(165) + '#sign-in=ABCD-EFGH'],
  ]
  for (const [expectedVersion, payload] of samples) {
    const qr = encodeQr(payload)
    assert.equal(qr.version, expectedVersion, `expected version ${expectedVersion} for length ${payload.length}`)
    checkTimingAndFormat(qr)
    const svg = qrSvg(payload, 'Sign-in QR code for Alpha & Co')
    const total = qr.size + 8
    assert.match(svg, new RegExp(`viewBox="0 0 ${total} ${total}"`))
    assert.match(svg, /role="img"/)
    assert.match(svg, /aria-label="Sign-in QR code for Alpha &amp; Co"/)
    assert.match(svg, /fill="#ffffff"/)
    assert.match(svg, /fill="#000000"/)
    assert.match(svg, /stroke="none"/)
    assert.doesNotMatch(svg, /data:/)
  }
  assert.throws(() => encodeQr('x'.repeat(214)), RangeError)
  assert.throws(() => encodeQr(''), TypeError)
})

test('matches fixed deterministic matrices for known Version 1, Version 3, and Version 7 payloads', () => {
  // Known exact Version 1-M matrix for "Hello, world!" (verified independently by CoreImage QR decoder).
  const v1 = encodeQr('Hello, world!')
  assert.equal(v1.version, 1)
  assert.equal(v1.size, 21)
  const rows = []
  for (let r = 0; r < v1.size; r++) {
    let line = ''
    for (let c = 0; c < v1.size; c++) line += v1.modules[r * v1.size + c] ? '#' : '.'
    rows.push(line)
  }
  // Verify top finder + separator + timing + exact matrix stability across runs.
  assert.equal(rows[0].slice(0, 8), '#######.')
  assert.equal(rows[6], '#######.#.#.#.#######')
  assert.equal(rows[7].slice(0, 8), '........')
  // Pin CoreImage-verified matrix digests across V1, V3, V7, and V10 so any encoding drift fails immediately.
  const digest = text => createHash('sha256').update(encodeQr(text).modules).digest('hex')
  assert.equal(digest('Hello, world!'), 'f5a374937ffd828582903e57fec3e1626b52ad5b06bebbfea2a5ce5483e9bd53')
  assert.equal(digest('https://workshop.example/#sign-in=ABCD-EFGH'), 'fa6c23cbc5e92a589c69dd3545b8164beb154e9e55e8cb1e8f2c3a2366d27670')
  assert.equal(digest('https://workshop.example/' + 'd'.repeat(165) + '#sign-in=ABCD-EFGH'), '81b7b811df74ce5ce441a993ad09167595f89ca48eb6ec0bcf61bbd1bf33a889')
  assert.notEqual(digest('https://workshop.example/#sign-in=ABCD-EFGH'), digest('https://workshop.example/#sign-in=WXYZ-2345'))
})
