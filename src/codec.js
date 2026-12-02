// テキスト ⇄ ボール列（パケット）の変換
// 1パケット = 宛先 2ビット + 順番号 4ビット + データ 8ビット（UTF-8 の1バイト）= ボール14個

export const ADDRESSES = { B: [0, 1], C: [1, 0] };
export const ADDR_BITS = 2;
export const SEQ_BITS = 4;
export const DATA_BITS = 8;
export const PACKET_BITS = ADDR_BITS + SEQ_BITS + DATA_BITS;
export const SEQ_MOD = 1 << SEQ_BITS;

export function addrOf(bits) {
  for (const [name, a] of Object.entries(ADDRESSES)) {
    if (a.every((b, i) => b === bits[i])) return name;
  }
  return null;
}

export const numToBits = (n, width) => Array.from({ length: width }, (_, i) => (n >> (width - 1 - i)) & 1);
export const bitsToNum = (bits) => bits.reduce((acc, b) => acc * 2 + b, 0);

export function makePacketBits(dest, seq, byte) {
  return [...ADDRESSES[dest], ...numToBits(seq, SEQ_BITS), ...numToBits(byte, DATA_BITS)];
}

export const bitKind = (i) => (i < ADDR_BITS ? 'addr' : i < ADDR_BITS + SEQ_BITS ? 'seq' : 'data');

export function formatBits(bits) {
  return `<span class="a">${bits.slice(0, ADDR_BITS).join('')}</span>|<span class="s">${bits
    .slice(ADDR_BITS, ADDR_BITS + SEQ_BITS)
    .join('')}</span>|${bits.slice(ADDR_BITS + SEQ_BITS).join('')}`;
}

export function formatByte(byte) {
  return byte >= 0x20 && byte < 0x7f ? `'${String.fromCharCode(byte)}'` : `0x${byte.toString(16).padStart(2, '0')}`;
}

// 届いたボールを順に読み、14個ごとに1パケットへまとめる
export class Framer {
  constructor() { this.bits = []; }
  reset() { this.bits = []; }
  push(bit) {
    this.bits.push(bit);
    if (this.bits.length < PACKET_BITS) return null;
    const bits = this.bits;
    this.bits = [];
    return {
      bits,
      addr: addrOf(bits),
      seq: bitsToNum(bits.slice(ADDR_BITS, ADDR_BITS + SEQ_BITS)),
      byte: bitsToNum(bits.slice(ADDR_BITS + SEQ_BITS)),
    };
  }
}

// 受信側: 順番号で並べ直し、抜けがあれば届くまで待つ（選択的再送方式）
export class ReliableReceiver {
  constructor() { this.reset(); }
  reset() {
    this.next = 0;
    this.buf = new Map();
    this.decoder = new TextDecoder('utf-8');
    this.text = '';
    this.dups = 0;
  }
  append(byte) {
    this.text += this.decoder.decode(new Uint8Array([byte]), { stream: true });
  }
  // reliable=false のときは届いた順にそのまま文字にする（抜けはそのまま欠ける）
  accept(seq, byte, reliable) {
    if (!reliable) { this.append(byte); return { dup: false }; }
    const ahead = (seq - this.next + SEQ_MOD) % SEQ_MOD;
    if (ahead >= SEQ_MOD / 2 || this.buf.has(seq)) { this.dups++; return { dup: true }; }
    this.buf.set(seq, byte);
    while (this.buf.has(this.next)) {
      this.append(this.buf.get(this.next));
      this.buf.delete(this.next);
      this.next = (this.next + 1) % SEQ_MOD;
    }
    return { dup: false };
  }
  get waitingFor() { return this.buf.size ? this.next : null; }
}
