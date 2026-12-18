// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, EC levels L/M, Versions 1..15)
// with Unicode half-block terminal and SVG renderers for `devshell mobile` and Web UI.

export type QrErrorCorrectionLevel = "L" | "M";

export interface QrMatrix {
    readonly modules: readonly (readonly boolean[])[];
    readonly size: number;
    readonly version: number;
}

interface VersionSpec {
    readonly ecCodewordsPerBlock: number;
    readonly group1Blocks: number;
    readonly group1DataCodewords: number;
    readonly group2Blocks: number;
    readonly group2DataCodewords: number;
}

// ISO/IEC 18004 Table 9 — EC Level L (index 0 = version 1 .. index 14 = version 15)
const VERSION_SPECS_L: readonly VersionSpec[] = [
    {
        ecCodewordsPerBlock: 7,
        group1Blocks: 1,
        group1DataCodewords: 19,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 10,
        group1Blocks: 1,
        group1DataCodewords: 34,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 15,
        group1Blocks: 1,
        group1DataCodewords: 55,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 20,
        group1Blocks: 1,
        group1DataCodewords: 80,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 26,
        group1Blocks: 1,
        group1DataCodewords: 108,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 18,
        group1Blocks: 2,
        group1DataCodewords: 68,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 20,
        group1Blocks: 2,
        group1DataCodewords: 78,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 24,
        group1Blocks: 2,
        group1DataCodewords: 97,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 30,
        group1Blocks: 2,
        group1DataCodewords: 116,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 18,
        group1Blocks: 2,
        group1DataCodewords: 68,
        group2Blocks: 2,
        group2DataCodewords: 69,
    },
    {
        ecCodewordsPerBlock: 20,
        group1Blocks: 4,
        group1DataCodewords: 81,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 24,
        group1Blocks: 2,
        group1DataCodewords: 92,
        group2Blocks: 2,
        group2DataCodewords: 93,
    },
    {
        ecCodewordsPerBlock: 26,
        group1Blocks: 4,
        group1DataCodewords: 107,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 30,
        group1Blocks: 3,
        group1DataCodewords: 115,
        group2Blocks: 1,
        group2DataCodewords: 116,
    },
    {
        ecCodewordsPerBlock: 22,
        group1Blocks: 5,
        group1DataCodewords: 87,
        group2Blocks: 1,
        group2DataCodewords: 88,
    },
];

// ISO/IEC 18004 Table 9 — EC Level M (index 0 = version 1 .. index 14 = version 15)
const VERSION_SPECS_M: readonly VersionSpec[] = [
    {
        ecCodewordsPerBlock: 10,
        group1Blocks: 1,
        group1DataCodewords: 16,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 16,
        group1Blocks: 1,
        group1DataCodewords: 28,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 26,
        group1Blocks: 1,
        group1DataCodewords: 44,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 18,
        group1Blocks: 2,
        group1DataCodewords: 32,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 24,
        group1Blocks: 2,
        group1DataCodewords: 43,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 16,
        group1Blocks: 4,
        group1DataCodewords: 27,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 18,
        group1Blocks: 4,
        group1DataCodewords: 31,
        group2Blocks: 0,
        group2DataCodewords: 0,
    },
    {
        ecCodewordsPerBlock: 22,
        group1Blocks: 2,
        group1DataCodewords: 38,
        group2Blocks: 2,
        group2DataCodewords: 39,
    },
    {
        ecCodewordsPerBlock: 22,
        group1Blocks: 3,
        group1DataCodewords: 36,
        group2Blocks: 2,
        group2DataCodewords: 37,
    },
    {
        ecCodewordsPerBlock: 26,
        group1Blocks: 4,
        group1DataCodewords: 43,
        group2Blocks: 1,
        group2DataCodewords: 44,
    },
    {
        ecCodewordsPerBlock: 30,
        group1Blocks: 1,
        group1DataCodewords: 50,
        group2Blocks: 4,
        group2DataCodewords: 51,
    },
    {
        ecCodewordsPerBlock: 22,
        group1Blocks: 6,
        group1DataCodewords: 36,
        group2Blocks: 2,
        group2DataCodewords: 37,
    },
    {
        ecCodewordsPerBlock: 22,
        group1Blocks: 8,
        group1DataCodewords: 37,
        group2Blocks: 1,
        group2DataCodewords: 38,
    },
    {
        ecCodewordsPerBlock: 24,
        group1Blocks: 4,
        group1DataCodewords: 40,
        group2Blocks: 5,
        group2DataCodewords: 41,
    },
    {
        ecCodewordsPerBlock: 24,
        group1Blocks: 5,
        group1DataCodewords: 41,
        group2Blocks: 5,
        group2DataCodewords: 42,
    },
];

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

// GF(256) with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
        GF_EXP[i] = x;
        GF_LOG[x] = i;
        x = x << 1;
        if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) {
        GF_EXP[i] = GF_EXP[i - 255]!;
    }
}

function gfMul(a: number, b: number): number {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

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
        for (let j = 0; j < ecCount - 1; j += 1) {
            result[j] = result[j + 1]!;
        }
        result[ecCount - 1] = 0;
        if (factor !== 0) {
            for (let j = 0; j < ecCount; j += 1) {
                result[j] = result[j]! ^ gfMul(gen[j + 1]!, factor);
            }
        }
    }
    return result;
}

function totalDataCodewords(spec: VersionSpec): number {
    return (
        spec.group1Blocks * spec.group1DataCodewords + spec.group2Blocks * spec.group2DataCodewords
    );
}

function chooseVersion(
    byteLength: number,
    ecLevel: QrErrorCorrectionLevel,
): {
    spec: VersionSpec;
    version: number;
} {
    const table = ecLevel === "L" ? VERSION_SPECS_L : VERSION_SPECS_M;
    for (let i = 0; i < table.length; i += 1) {
        const version = i + 1;
        const spec = table[i]!;
        const countBits = version <= 9 ? 8 : 16;
        const headerBits = 4 + countBits;
        const totalBits = totalDataCodewords(spec) * 8;
        if (headerBits + byteLength * 8 <= totalBits) {
            return { spec, version };
        }
    }
    throw new Error(`QR payload (${byteLength} bytes) exceeds maximum supported length.`);
}

function buildDataCodewords(payload: Uint8Array, version: number, spec: VersionSpec): Uint8Array {
    const capacity = totalDataCodewords(spec);
    const bits: number[] = [];
    const pushBits = (value: number, length: number): void => {
        for (let i = length - 1; i >= 0; i -= 1) {
            bits.push((value >>> i) & 1);
        }
    };

    // Byte mode indicator: 0100
    pushBits(0b0100, 4);
    pushBits(payload.length, version <= 9 ? 8 : 16);
    for (const byte of payload) {
        pushBits(byte, 8);
    }

    const totalBits = capacity * 8;
    const terminator = Math.min(4, totalBits - bits.length);
    for (let i = 0; i < terminator; i += 1) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const bytes = new Uint8Array(capacity);
    const dataBytes = bits.length / 8;
    for (let i = 0; i < dataBytes; i += 1) {
        let value = 0;
        for (let b = 0; b < 8; b += 1) {
            value = (value << 1) | bits[i * 8 + b]!;
        }
        bytes[i] = value;
    }

    const pad = [0xec, 0x11];
    for (let i = dataBytes; i < capacity; i += 1) {
        bytes[i] = pad[(i - dataBytes) % 2]!;
    }
    return bytes;
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpec): Uint8Array {
    const dataBlocks: Uint8Array[] = [];
    const ecBlocks: Uint8Array[] = [];
    let offset = 0;

    for (let i = 0; i < spec.group1Blocks; i += 1) {
        const block = data.subarray(offset, offset + spec.group1DataCodewords);
        offset += spec.group1DataCodewords;
        dataBlocks.push(block);
        ecBlocks.push(rsComputeEc(block, spec.ecCodewordsPerBlock));
    }
    for (let i = 0; i < spec.group2Blocks; i += 1) {
        const block = data.subarray(offset, offset + spec.group2DataCodewords);
        offset += spec.group2DataCodewords;
        dataBlocks.push(block);
        ecBlocks.push(rsComputeEc(block, spec.ecCodewordsPerBlock));
    }

    const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
    const totalBlocks = spec.group1Blocks + spec.group2Blocks;
    const output = new Uint8Array(data.length + totalBlocks * spec.ecCodewordsPerBlock);
    let pos = 0;

    for (let col = 0; col < maxDataLen; col += 1) {
        for (const block of dataBlocks) {
            if (col < block.length) {
                output[pos++] = block[col]!;
            }
        }
    }
    for (let col = 0; col < spec.ecCodewordsPerBlock; col += 1) {
        for (const block of ecBlocks) {
            output[pos++] = block[col]!;
        }
    }
    return output;
}

function createEmptyGrid(size: number): boolean[][] {
    return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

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
                const dark =
                    inOuter &&
                    (r === 0 ||
                        r === 6 ||
                        c === 0 ||
                        c === 6 ||
                        (r >= 2 && r <= 4 && c >= 2 && c <= 4));
                set(top + r, left + c, dark);
            }
        }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i += 1) {
        const dark = i % 2 === 0;
        set(6, i, dark);
        set(i, 6, dark);
    }

    // Alignment patterns
    const centers = ALIGNMENT_CENTERS[version - 1] ?? [];
    for (const r of centers) {
        for (const c of centers) {
            if (isFunction[r]?.[c]) continue;
            for (let dr = -2; dr <= 2; dr += 1) {
                for (let dc = -2; dc <= 2; dc += 1) {
                    const dist = Math.max(Math.abs(dr), Math.abs(dc));
                    set(r + dr, c + dc, dist !== 1);
                }
            }
        }
    }

    // Dark module
    set(size - 8, 8, true);

    // Reserve format information areas
    for (let i = 0; i <= 8; i += 1) {
        if (!isFunction[8]![i]) set(8, i, false);
        if (!isFunction[i]![8]) set(i, 8, false);
    }
    for (let i = size - 8; i < size; i += 1) {
        set(8, i, false);
        set(i, 8, false);
    }

    // Version information (versions >= 7)
    if (version >= 7) {
        let rem = version;
        for (let i = 0; i < 12; i += 1) {
            rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
        }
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
    let bitIndex = 0;
    const totalBits = codewords.length * 8;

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
    // EC indicator bits: L = 01 (1), M = 00 (0)
    const ecBits = ecLevel === "L" ? 1 : 0;
    const data = (ecBits << 3) | mask;
    let rem = data;
    for (let i = 0; i < 10; i += 1) {
        rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    }
    const bits = ((data << 10) | rem) ^ 0x5412;
    const size = modules.length;

    for (let i = 0; i <= 5; i += 1) modules[i]![8] = ((bits >>> i) & 1) !== 0;
    modules[7]![8] = ((bits >>> 6) & 1) !== 0;
    modules[8]![8] = ((bits >>> 7) & 1) !== 0;
    modules[8]![7] = ((bits >>> 8) & 1) !== 0;
    for (let i = 9; i < 15; i += 1) modules[8]![14 - i] = ((bits >>> i) & 1) !== 0;

    for (let i = 0; i < 8; i += 1) modules[8]![size - 1 - i] = ((bits >>> i) & 1) !== 0;
    for (let i = 8; i < 15; i += 1) modules[size - 15 + i]![8] = ((bits >>> i) & 1) !== 0;
    modules[size - 8]![8] = true;
}

function maskMatches(mask: number, row: number, col: number): boolean {
    switch (mask) {
        case 0:
            return (row + col) % 2 === 0;
        case 1:
            return row % 2 === 0;
        case 2:
            return col % 3 === 0;
        case 3:
            return (row + col) % 3 === 0;
        case 4:
            return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
        case 5:
            return ((row * col) % 2) + ((row * col) % 3) === 0;
        case 6:
            return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
        default:
            return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    }
}

function applyMask(mask: number, modules: boolean[][], isFunction: boolean[][]): void {
    const size = modules.length;
    for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
            if (!isFunction[r]![c] && maskMatches(mask, r, c)) {
                modules[r]![c] = !modules[r]![c]!;
            }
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
                if (runLen >= 5) p += 3 + (runLen - 5);
                runColor = color;
                runLen = 1;
            }
        }
        if (runLen >= 5) p += 3 + (runLen - 5);
        return p;
    };

    for (let i = 0; i < size; i += 1) {
        penalty += scoreLine((c) => modules[i]![c]!);
        penalty += scoreLine((r) => modules[r]![i]!);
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
    const matchesFinderLike = (get: (i: number) => boolean, start: number): boolean => {
        const a =
            get(start) &&
            !get(start + 1) &&
            get(start + 2) &&
            get(start + 3) &&
            get(start + 4) &&
            !get(start + 5) &&
            get(start + 6) &&
            !get(start + 7) &&
            !get(start + 8) &&
            !get(start + 9) &&
            !get(start + 10);
        const b =
            !get(start) &&
            !get(start + 1) &&
            !get(start + 2) &&
            !get(start + 3) &&
            get(start + 4) &&
            !get(start + 5) &&
            get(start + 6) &&
            get(start + 7) &&
            get(start + 8) &&
            !get(start + 9) &&
            get(start + 10);
        return a || b;
    };

    for (let i = 0; i < size; i += 1) {
        for (let j = 0; j <= size - 11; j += 1) {
            if (matchesFinderLike((c) => modules[i]![c]!, j)) penalty += 40;
            if (matchesFinderLike((r) => modules[r]![i]!, j)) penalty += 40;
        }
    }

    // Rule 4: dark/light balance
    let darkCount = 0;
    for (let r = 0; r < size; r += 1) {
        for (let c = 0; c < size; c += 1) {
            if (modules[r]![c]) darkCount += 1;
        }
    }
    const total = size * size;
    const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
    penalty += k * 10;

    return penalty;
}

export function encodeQrCode(text: string, ecLevel: QrErrorCorrectionLevel = "M"): QrMatrix {
    const payload = new TextEncoder().encode(text);
    const { spec, version } = chooseVersion(payload.length, ecLevel);
    const data = buildDataCodewords(payload, version, spec);
    const interleaved = interleaveBlocks(data, spec);
    const size = version * 4 + 17;

    const baseModules = createEmptyGrid(size);
    const isFunction = createEmptyGrid(size);
    drawFunctionPatterns(version, baseModules, isFunction);
    drawCodewords(interleaved, baseModules, isFunction);

    let bestMask = 0;
    let bestPenalty = Number.POSITIVE_INFINITY;
    let bestModules = baseModules;

    for (let mask = 0; mask < 8; mask += 1) {
        const candidate = baseModules.map((row) => [...row]);
        applyMask(mask, candidate, isFunction);
        drawFormatBits(ecLevel, mask, candidate);
        const penalty = evaluatePenalty(candidate);
        if (penalty < bestPenalty) {
            bestPenalty = penalty;
            bestMask = mask;
            bestModules = candidate;
        }
    }
    // Keep bestMask referenced cleanly
    void bestMask;

    return {
        modules: bestModules,
        size,
        version,
    };
}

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
        if (r < 0 || r >= qr.size || c < 0 || c >= qr.size) return true;
        return !qr.modules[r]![c]!;
    };

    const lines: string[] = [];
    for (let r = 0; r < total; r += 2) {
        let line = "";
        for (let c = 0; c < total; c += 1) {
            const topLight = isLight(r, c);
            const bottomLight = r + 1 < total ? isLight(r + 1, c) : true;
            if (topLight && bottomLight) line += "█";
            else if (topLight && !bottomLight) line += "▀";
            else if (!topLight && bottomLight) line += "▄";
            else line += " ";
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
            if (qr.modules[r]![c]) {
                paths.push(`M${c + border},${r + border}h1v1h-1z`);
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${paths.join("")}" fill="#0f172a"/></svg>`;
}
