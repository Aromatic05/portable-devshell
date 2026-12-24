// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC levels L/M, Versions 1..15)
// with Unicode half-block terminal and SVG renderers for `devshell mobile` and Web UI.

export type QrErrorCorrectionLevel = "L" | "M";

export interface QrMatrix {
    readonly modules: readonly (readonly boolean[])[];
    readonly size: number;
    readonly version: number;
}

// Tuple: [ecCodewordsPerBlock, group1Blocks, group1DataCodewords, group2Blocks?, group2DataCodewords?]
type VersionTuple = readonly [number, number, number, number?, number?];

// ISO/IEC 18004 Table 9 — index 0 = version 1 .. index 14 = version 15
const VERSION_SPECS: Record<QrErrorCorrectionLevel, readonly VersionTuple[]> = {
    L: [
        [7, 1, 19],
        [10, 1, 34],
        [15, 1, 55],
        [20, 1, 80],
        [26, 1, 108],
        [18, 2, 68],
        [20, 2, 78],
        [24, 2, 97],
        [30, 2, 116],
        [18, 2, 68, 2, 69],
        [20, 4, 81],
        [24, 2, 92, 2, 93],
        [26, 4, 107],
        [30, 3, 115, 1, 116],
        [22, 5, 87, 1, 88],
    ],
    M: [
        [10, 1, 16],
        [16, 1, 28],
        [26, 1, 44],
        [18, 2, 32],
        [24, 2, 43],
        [16, 4, 27],
        [18, 4, 31],
        [22, 2, 38, 2, 39],
        [22, 3, 36, 2, 37],
        [26, 4, 43, 1, 44],
        [30, 1, 50, 4, 51],
        [22, 6, 36, 2, 37],
        [22, 8, 37, 1, 38],
        [24, 4, 40, 5, 41],
        [24, 5, 41, 5, 42],
    ],
};

// ISO/IEC 18004 Annex E — Alignment pattern center coordinates (versions 1..15)
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50],
    [6, 30, 54],
    [6, 32, 58],
    [6, 34, 62],
    [6, 26, 46, 66],
    [6, 26, 48, 70],
];

const MASK_PREDICATES: readonly ((r: number, c: number) => boolean)[] = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
}
GF_EXP[510] = GF_EXP[0]!;
GF_EXP[511] = GF_EXP[1]!;

const gfMul = (a: number, b: number): number =>
    a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;

function rsGeneratorPoly(degree: number): Uint8Array {
    let poly = new Uint8Array([1]);
    for (let i = 0; i < degree; i += 1) {
        const next = new Uint8Array(poly.length + 1);
        const factor = GF_EXP[i]!;
        for (let j = 0; j < poly.length; j += 1) {
            next[j] = next[j]! ^ poly[j]!;
            next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
        }
        poly = next;
    }
    return poly;
}

function rsComputeEc(data: Uint8Array, ecCount: number): Uint8Array {
    const gen = rsGeneratorPoly(ecCount);
    const result = new Uint8Array(ecCount);
    for (let i = 0; i < data.length; i += 1) {
        const factor = data[i]! ^ result[0]!;
        result.copyWithin(0, 1);
        result[ecCount - 1] = 0;
        if (factor !== 0) {
            for (let j = 0; j < ecCount; j += 1)
                result[j] = result[j]! ^ gfMul(gen[j + 1]!, factor);
        }
    }
    return result;
}

const totalDataCodewords = ([, g1B, g1D, g2B = 0, g2D = 0]: VersionTuple): number =>
    g1B * g1D + g2B * g2D;

function chooseVersion(
    byteLength: number,
    ecLevel: QrErrorCorrectionLevel,
): { spec: VersionTuple; version: number } {
    const table = VERSION_SPECS[ecLevel];
    for (let i = 0; i < table.length; i += 1) {
        const version = i + 1;
        const spec = table[i]!;
        if (4 + (version <= 9 ? 8 : 16) + byteLength * 8 <= totalDataCodewords(spec) * 8) {
            return { spec, version };
        }
    }
    throw new Error(`QR payload (${byteLength} bytes) exceeds maximum supported length.`);
}

function buildDataCodewords(payload: Uint8Array, version: number, spec: VersionTuple): Uint8Array {
    const capacity = totalDataCodewords(spec);
    const bits: number[] = [];
    const pushBits = (value: number, length: number): void => {
        for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
    };

    pushBits(0b0100, 4); // Byte mode indicator
    pushBits(payload.length, version <= 9 ? 8 : 16);
    for (const byte of payload) pushBits(byte, 8);

    const terminator = Math.min(4, capacity * 8 - bits.length);
    for (let i = 0; i < terminator; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const bytes = new Uint8Array(capacity);
    const dataBytes = bits.length / 8;
    for (let i = 0; i < dataBytes; i += 1) {
        let value = 0;
        for (let b = 0; b < 8; b += 1) value = (value << 1) | bits[i * 8 + b]!;
        bytes[i] = value;
    }
    for (let i = dataBytes; i < capacity; i += 1) {
        bytes[i] = (i - dataBytes) % 2 === 0 ? 0xec : 0x11;
    }
    return bytes;
}

function interleaveBlocks(
    data: Uint8Array,
    [ecCount, g1B, g1D, g2B = 0, g2D = 0]: VersionTuple,
): Uint8Array {
    const dataBlocks: Uint8Array[] = [];
    const ecBlocks: Uint8Array[] = [];
    let offset = 0;
    const pushGroup = (blocks: number, len: number): void => {
        for (let i = 0; i < blocks; i += 1) {
            const block = data.subarray(offset, offset + len);
            offset += len;
            dataBlocks.push(block);
            ecBlocks.push(rsComputeEc(block, ecCount));
        }
    };
    pushGroup(g1B, g1D);
    pushGroup(g2B, g2D);

    const output = new Uint8Array(data.length + (g1B + g2B) * ecCount);
    let pos = 0;
    for (let col = 0; col < Math.max(g1D, g2D); col += 1) {
        for (const block of dataBlocks) if (col < block.length) output[pos++] = block[col]!;
    }
    for (let col = 0; col < ecCount; col += 1) {
        for (const block of ecBlocks) output[pos++] = block[col]!;
    }
    return output;
}

const createEmptyGrid = (size: number): boolean[][] =>
    Array.from({ length: size }, () => Array<boolean>(size).fill(false));

function drawFunctionPatterns(
    version: number,
    modules: boolean[][],
    isFunction: boolean[][],
): void {
    const size = modules.length;
    const set = (row: number, col: number, dark: boolean): void => {
        if (row < 0 || row >= size || col < 0 || col >= size) return;
        modules[row]![col] = dark;
        isFunction[row]![col] = true;
    };
    const drawFinder = (top: number, left: number): void => {
        for (let r = -1; r <= 7; r += 1) {
            for (let c = -1; c <= 7; c += 1) {
                const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
                set(
                    top + r,
                    left + c,
                    inOuter &&
                        (r === 0 ||
                            r === 6 ||
                            c === 0 ||
                            c === 6 ||
                            (r >= 2 && r <= 4 && c >= 2 && c <= 4)),
                );
            }
        }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);
    for (let i = 8; i < size - 8; i += 1) {
        set(6, i, i % 2 === 0);
        set(i, 6, i % 2 === 0);
    }

    const centers = ALIGNMENT_CENTERS[version - 1] ?? [];
    for (const r of centers) {
        for (const c of centers) {
            if (isFunction[r]?.[c]) continue;
            for (let dr = -2; dr <= 2; dr += 1) {
                for (let dc = -2; dc <= 2; dc += 1) {
                    set(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
                }
            }
        }
    }

    set(size - 8, 8, true);
    for (let i = 0; i <= 8; i += 1) {
        if (!isFunction[8]![i]) set(8, i, false);
        if (!isFunction[i]![8]) set(i, 8, false);
    }
    for (let i = size - 8; i < size; i += 1) {
        set(8, i, false);
        set(i, 8, false);
    }

    if (version >= 7) {
        let rem = version;
        for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
        const bits = (version << 12) | rem;
        for (let i = 0; i < 18; i += 1) {
            const dark = ((bits >>> i) & 1) !== 0;
            const a = size - 11 + (i % 3);
            const b = Math.floor(i / 3);
            set(a, b, dark);
            set(b, a, dark);
        }
    }
}

function drawCodewords(codewords: Uint8Array, modules: boolean[][], isFunction: boolean[][]): void {
    const size = modules.length;
    const totalBits = codewords.length * 8;
    let bitIndex = 0;
    for (let right = size - 1; right >= 1; right -= 2) {
        if (right === 6) right = 5;
        const upward = ((right + 1) & 2) === 0;
        for (let vert = 0; vert < size; vert += 1) {
            const row = upward ? size - 1 - vert : vert;
            for (let j = 0; j < 2; j += 1) {
                const col = right - j;
                if (isFunction[row]![col]) continue;
                let dark = false;
                if (bitIndex < totalBits) {
                    dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) !== 0;
                    bitIndex += 1;
                }
                modules[row]![col] = dark;
            }
        }
    }
}

function drawFormatBits(ecLevel: QrErrorCorrectionLevel, mask: number, modules: boolean[][]): void {
    const data = ((ecLevel === "L" ? 1 : 0) << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = ((data << 10) | rem) ^ 0x5412;
    const bit = (i: number): boolean => ((bits >>> i) & 1) !== 0;
    const size = modules.length;

    for (let i = 0; i <= 5; i += 1) modules[i]![8] = bit(i);
    modules[7]![8] = bit(6);
    modules[8]![8] = bit(7);
    modules[8]![7] = bit(8);
    for (let i = 9; i < 15; i += 1) modules[8]![14 - i] = bit(i);
    for (let i = 0; i < 8; i += 1) modules[8]![size - 1 - i] = bit(i);
    for (let i = 8; i < 15; i += 1) modules[size - 15 + i]![8] = bit(i);
    modules[size - 8]![8] = true;
}

function applyMask(mask: number, modules: boolean[][], isFunction: boolean[][]): void {
    const size = modules.length;
    const match = MASK_PREDICATES[mask] ?? MASK_PREDICATES[7]!;
    for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
            if (!isFunction[r]![c] && match(r, c)) modules[r]![c] = !modules[r]![c]!;
        }
    }
}

function evaluatePenalty(modules: boolean[][]): number {
    const size = modules.length;
    let penalty = 0;

    // Rule 1: adjacent runs of 5+ same-color modules in rows and columns
    const scoreLine = (get: (i: number) => boolean): number => {
        let p = 0;
        let runColor = get(0);
        let runLen = 1;
        for (let i = 1; i < size; i += 1) {
            const color = get(i);
            if (color === runColor) {
                runLen += 1;
            } else {
                if (runLen >= 5) p += runLen - 2;
                runColor = color;
                runLen = 1;
            }
        }
        return runLen >= 5 ? p + runLen - 2 : p;
    };
    for (let i = 0; i < size; i += 1) {
        penalty += scoreLine((c) => modules[i]![c]!) + scoreLine((r) => modules[r]![i]!);
    }

    // Rule 2: 2x2 blocks of same color
    for (let r = 0; r < size - 1; r += 1) {
        for (let c = 0; c < size - 1; c += 1) {
            const color = modules[r]![c]!;
            if (
                color === modules[r]![c + 1]! &&
                color === modules[r + 1]![c]! &&
                color === modules[r + 1]![c + 1]!
            ) {
                penalty += 3;
            }
        }
    }

    // Rule 3: finder-like 1:1:3:1:1 patterns with 4-module quiet side
    const isFinderLike = (get: (i: number) => boolean, start: number): boolean => {
        let bits = 0;
        for (let k = 0; k < 11; k += 1) bits = (bits << 1) | (get(start + k) ? 1 : 0);
        return bits === 0b10111010000 || bits === 0b00001011101;
    };
    for (let i = 0; i < size; i += 1) {
        for (let j = 0; j <= size - 11; j += 1) {
            if (isFinderLike((c) => modules[i]![c]!, j)) penalty += 40;
            if (isFinderLike((r) => modules[r]![i]!, j)) penalty += 40;
        }
    }

    // Rule 4: dark/light balance
    let darkCount = 0;
    for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) if (modules[r]![c]) darkCount += 1;
    }
    const total = size * size;
    return penalty + Math.floor(Math.abs(darkCount * 20 - total * 10) / total) * 10;
}

export function encodeQrCode(text: string, ecLevel: QrErrorCorrectionLevel = "M"): QrMatrix {
    const payload = new TextEncoder().encode(text);
    const { spec, version } = chooseVersion(payload.length, ecLevel);
    const interleaved = interleaveBlocks(buildDataCodewords(payload, version, spec), spec);
    const size = version * 4 + 17;

    const baseModules = createEmptyGrid(size);
    const isFunction = createEmptyGrid(size);
    drawFunctionPatterns(version, baseModules, isFunction);
    drawCodewords(interleaved, baseModules, isFunction);

    let bestPenalty = Number.POSITIVE_INFINITY;
    let bestModules = baseModules;
    for (let mask = 0; mask < 8; mask += 1) {
        const candidate = baseModules.map((row) => [...row]);
        applyMask(mask, candidate, isFunction);
        drawFormatBits(ecLevel, mask, candidate);
        const penalty = evaluatePenalty(candidate);
        if (penalty < bestPenalty) {
            bestPenalty = penalty;
            bestModules = candidate;
        }
    }

    return { modules: bestModules, size, version };
}

const TERMINAL_GLYPHS = [" ", "▄", "▀", "█"] as const;

/**
 * Renders a QR code using Unicode half-block characters for crisp, scannable
 * terminal output (inverted: white border + dark modules on dark terminals).
 */
export function renderQrTerminal(
    text: string,
    options: { border?: number; ecLevel?: QrErrorCorrectionLevel } = {},
): string {
    const border = options.border ?? 2;
    const qr = encodeQrCode(text, options.ecLevel ?? "M");
    const total = qr.size + border * 2;
    const isLight = (row: number, col: number): boolean => {
        const r = row - border;
        const c = col - border;
        return r < 0 || r >= qr.size || c < 0 || c >= qr.size || !qr.modules[r]![c]!;
    };

    const lines: string[] = [];
    for (let r = 0; r < total; r += 2) {
        let line = "";
        for (let c = 0; c < total; c += 1) {
            const topLight = isLight(r, c) ? 2 : 0;
            const bottomLight = r + 1 < total ? (isLight(r + 1, c) ? 1 : 0) : 1;
            line += TERMINAL_GLYPHS[topLight | bottomLight]!;
        }
        lines.push(line);
    }
    return lines.join("\n");
}

/** Renders a clean, crisp SVG QR code with a white quiet zone for web modals. */
export function renderQrSvg(
    text: string,
    options: { border?: number; ecLevel?: QrErrorCorrectionLevel } = {},
): string {
    const border = options.border ?? 3;
    const qr = encodeQrCode(text, options.ecLevel ?? "M");
    const total = qr.size + border * 2;
    const paths: string[] = [];
    for (let r = 0; r < qr.size; r += 1) {
        for (let c = 0; c < qr.size; c += 1) {
            if (qr.modules[r]![c]) paths.push(`M${c + border},${r + border}h1v1h-1z`);
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths.join("")}" fill="#0f172a"/></svg>`;
}
