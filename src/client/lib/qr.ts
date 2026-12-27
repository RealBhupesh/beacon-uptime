/**
 * A QR code encoder (ISO/IEC 18004): byte mode, error correction level M, all 40 sizes.
 * It exists so that the authenticator secret never has to leave the browser to be drawn.
 */
export type QrMatrix = boolean[][];

// Level M, indexed by version - 1.
const EC_PER_BLOCK = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

/** Data and error correction codewords that fit once every fixed pattern is placed. */
function totalCodewords(version: number): number {
  let modules = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignments = Math.floor(version / 7) + 2;
    modules -= (25 * alignments - 10) * alignments - 55;
    if (version >= 7) modules -= 36;
  }
  return Math.floor(modules / 8);
}

const dataCodewords = (version: number) => totalCodewords(version) - EC_PER_BLOCK[version - 1] * BLOCKS[version - 1];

/** Multiplies in GF(2^8) with the polynomial QR codes use, x^8 + x^4 + x^3 + x^2 + 1. */
function multiply(left: number, right: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    if ((right >>> bit) & 1) product ^= left;
  }
  return product;
}

export function errorCorrection(data: number[], length: number): number[] {
  const generator = Array<number>(length).fill(0);
  generator[length - 1] = 1;
  let root = 1;
  for (let degree = 0; degree < length; degree += 1) {
    for (let index = 0; index < length; index += 1) {
      generator[index] = multiply(generator[index], root) ^ (generator[index + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  const remainder = Array<number>(length).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift()!;
    remainder.push(0);
    generator.forEach((coefficient, index) => (remainder[index] ^= multiply(coefficient, factor)));
  }
  return remainder;
}

/** The value followed by its BCH check bits. */
function withCheckBits(value: number, checkBits: number, generator: number): number {
  let remainder = value;
  for (let index = 0; index < checkBits; index += 1) remainder = (remainder << 1) ^ ((remainder >>> (checkBits - 1)) * generator);
  return (value << checkBits) | remainder;
}

/** Error correction level M is 00, so only the mask is left to encode. */
export const formatBits = (mask: number) => withCheckBits(mask, 10, 0x537) ^ 0x5412;
export const versionBits = (version: number) => withCheckBits(version, 12, 0x1f25);

function codewords(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version);
  const bits: number[] = [];
  const put = (value: number, length: number) => {
    for (let bit = length - 1; bit >= 0; bit -= 1) bits.push((value >>> bit) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach((byte) => put(byte, 8));
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data: number[] = [];
  for (let index = 0; index < bits.length; index += 8) data.push(parseInt(bits.slice(index, index + 8).join(""), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  // The last blocks are one codeword longer when the data does not divide evenly.
  const count = BLOCKS[version - 1];
  const short = Math.floor(capacity / count);
  const longFrom = count - (capacity % count);
  const blocks: number[][] = [];
  for (let index = 0, start = 0; index < count; index += 1) {
    const end = start + short + (index >= longFrom ? 1 : 0);
    blocks.push(data.slice(start, end));
    start = end;
  }
  const checks = blocks.map((block) => errorCorrection(block, EC_PER_BLOCK[version - 1]));
  const interleave = (rows: number[][]) =>
    Array.from({ length: Math.max(...rows.map((row) => row.length)) }, (_, column) =>
      rows.filter((row) => column < row.length).map((row) => row[column]),
    ).flat();
  return [...interleave(blocks), ...interleave(checks)];
}

function alignmentPositions(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + count * 3 + 5) / (count * 4 - 4)) * 2;
  return [6, ...Array.from({ length: count - 1 }, (_, index) => version * 4 + 10 - (count - 2 - index) * step)];
}

const MASKS: Array<(row: number, column: number) => boolean> = [
  (row, column) => (row + column) % 2 === 0,
  (row) => row % 2 === 0,
  (_, column) => column % 3 === 0,
  (row, column) => (row + column) % 3 === 0,
  (row, column) => (Math.floor(row / 2) + Math.floor(column / 3)) % 2 === 0,
  (row, column) => ((row * column) % 2) + ((row * column) % 3) === 0,
  (row, column) => (((row * column) % 2) + ((row * column) % 3)) % 2 === 0,
  (row, column) => (((row + column) % 2) + ((row * column) % 3)) % 2 === 0,
];

function draw(version: number, data: number[], mask: number): QrMatrix {
  const size = version * 4 + 17;
  const modules: Array<Array<boolean | null>> = Array.from({ length: size }, () => Array<boolean | null>(size).fill(null));
  const set = (row: number, column: number, dark: boolean) => {
    if (row >= 0 && row < size && column >= 0 && column < size) modules[row][column] = dark;
  };
  /** Nested squares around a centre; rings maps the distance from it to dark or light. */
  const rings = (row: number, column: number, dark: boolean[]) => {
    const reach = dark.length - 1;
    for (let y = -reach; y <= reach; y += 1) {
      for (let x = -reach; x <= reach; x += 1) set(row + y, column + x, dark[Math.max(Math.abs(x), Math.abs(y))]);
    }
  };

  for (let index = 0; index < size; index += 1) {
    set(6, index, index % 2 === 0);
    set(index, 6, index % 2 === 0);
  }
  for (const [row, column] of [[3, 3], [3, size - 4], [size - 4, 3]]) rings(row, column, [true, true, false, true, false]);
  const positions = alignmentPositions(version);
  const last = positions.length - 1;
  positions.forEach((row, y) =>
    positions.forEach((column, x) => {
      const onFinder = (y === 0 && x === 0) || (y === 0 && x === last) || (y === last && x === 0);
      if (!onFinder) rings(row, column, [true, false, true]);
    }),
  );
  if (version >= 7) {
    const bits = versionBits(version);
    for (let index = 0; index < 18; index += 1) {
      const dark = ((bits >>> index) & 1) === 1;
      set(Math.floor(index / 3), size - 11 + (index % 3), dark);
      set(size - 11 + (index % 3), Math.floor(index / 3), dark);
    }
  }
  const format = formatBits(mask);
  for (let index = 0; index < 15; index += 1) {
    const dark = ((format >>> index) & 1) === 1;
    set(index < 6 ? index : index < 8 ? index + 1 : size - 15 + index, 8, dark);
    set(8, index < 8 ? size - 1 - index : index === 8 ? 7 : 14 - index, dark);
  }
  set(size - 8, 8, true);

  // Two columns at a time from the right, alternating upwards and downwards, skipping the timing column.
  let bit = 0;
  for (let right = size - 1, upwards = true; right >= 1; right -= 2, upwards = !upwards) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const row = upwards ? size - 1 - step : step;
      for (const column of [right, right - 1]) {
        if (modules[row][column] !== null) continue;
        const dark = (((data[bit >>> 3] ?? 0) >>> (7 - (bit & 7))) & 1) === 1;
        modules[row][column] = dark !== MASKS[mask](row, column);
        bit += 1;
      }
    }
  }
  return modules as QrMatrix;
}

/** Lower is easier to scan: penalises long runs, blocks, shapes like the corner squares and imbalance. */
function penalty(matrix: QrMatrix): number {
  const size = matrix.length;
  let score = 0;
  const lines = [...matrix, ...matrix.map((_, column) => matrix.map((row) => row[column]))];
  for (const line of lines) {
    const text = line.map((dark) => (dark ? "1" : "0")).join("");
    for (const run of text.match(/0{5,}|1{5,}/g) ?? []) score += run.length - 2;
    for (const shape of ["10111010000", "00001011101"]) {
      for (let at = text.indexOf(shape); at !== -1; at = text.indexOf(shape, at + 1)) score += 40;
    }
  }
  for (let row = 0; row < size - 1; row += 1) {
    for (let column = 0; column < size - 1; column += 1) {
      const dark = matrix[row][column];
      if (dark === matrix[row][column + 1] && dark === matrix[row + 1][column] && dark === matrix[row + 1][column + 1]) score += 3;
    }
  }
  const share = matrix.flat().filter(Boolean).length / (size * size);
  return score + Math.floor(Math.abs(share * 100 - 50) / 5) * 10;
}

/** Rows of modules, true being dark, without the light border a scanner needs around them. */
export function encodeQr(text: string, forcedMask?: number): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (version <= 40 && 4 + (version < 10 ? 8 : 16) + bytes.length * 8 > dataCodewords(version) * 8) version += 1;
  if (version > 40) throw new Error("This text is too long for a QR code");
  const data = codewords(bytes, version);
  if (forcedMask !== undefined) return draw(version, data, forcedMask);
  return MASKS.map((_, mask) => draw(version, data, mask)).reduce((best, next) => (penalty(next) < penalty(best) ? next : best));
}

/** Dark modules as an SVG path, one bar per horizontal run, offset by the border. */
export function qrPath(matrix: QrMatrix, border: number): string {
  let path = "";
  matrix.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (!row[x]) continue;
      let end = x;
      while (row[end + 1]) end += 1;
      path += `M${x + border} ${y + border}h${end - x + 1}v1h-${end - x + 1}z`;
      x = end;
    }
  });
  return path;
}
