/** MD5 of a short text as hex digits. Only for the hashed features of the locality model, which browsers cannot compute. */
const SHIFT = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21]
const SINE = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0)

export function md5(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const size = ((bytes.length + 8) >> 6) * 64 + 64
  const view = new DataView(new ArrayBuffer(size))
  bytes.forEach((b, i) => view.setUint8(i, b))
  view.setUint8(bytes.length, 0x80)
  view.setUint32(size - 8, bytes.length * 8, true)
  const state = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]
  for (let at = 0; at < size; at += 64) {
    let [a, b, c, d] = state
    for (let i = 0; i < 64; i++) {
      const round = i >> 4
      const f = round === 0 ? (b & c) | (~b & d) : round === 1 ? (d & b) | (~d & c) : round === 2 ? b ^ c ^ d : c ^ (b | ~d)
      const word = view.getInt32(at + 4 * (round === 0 ? i : round === 1 ? (5 * i + 1) % 16 : round === 2 ? (3 * i + 5) % 16 : (7 * i) % 16), true)
      const sum = (a + f + SINE[i] + word) | 0
      const s = SHIFT[round * 4 + (i % 4)]
      ;[a, d, c, b] = [d, c, b, (b + ((sum << s) | (sum >>> (32 - s)))) | 0]
    }
    state[0] = (state[0] + a) | 0
    state[1] = (state[1] + b) | 0
    state[2] = (state[2] + c) | 0
    state[3] = (state[3] + d) | 0
  }
  const out = new DataView(new ArrayBuffer(16))
  state.forEach((v, i) => out.setInt32(i * 4, v, true))
  return Array.from({ length: 16 }, (_, i) => out.getUint8(i).toString(16).padStart(2, '0')).join('')
}
