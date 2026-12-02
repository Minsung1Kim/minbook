import zlib from "node:zlib";
import { DetectedChartBox, detectRrBoxFromRgba } from "./chartBoxDetector";

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/**
 * Pure Node.js PNG decoder + R:R box pixel geometry detector.
 * Used as a server fallback when an existing stored PNG screenshot is analyzed without browser Canvas geometry.
 */
export function detectRrBoxFromPngBase64(base64Data: string): DetectedChartBox | null {
  try {
    const buf = Buffer.from(base64Data, "base64");
    const pngSig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (buf.length < 32 || !buf.subarray(0, 8).equals(pngSig)) {
      return null;
    }

    let pos = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks: Buffer[] = [];

    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString("ascii", pos + 4, pos + 8);
      if (pos + 8 + len > buf.length) break;
      const data = buf.subarray(pos + 8, pos + 8 + len);
      if (type === "IHDR" && len >= 13) {
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        bitDepth = data[8];
        colorType = data[9];
      } else if (type === "IDAT") {
        idatChunks.push(data);
      } else if (type === "IEND") {
        break;
      }
      pos += 12 + len;
    }

    // Support standard 8-bit RGB (2) and RGBA (6) PNGs
    if (
      width < 120 ||
      height < 120 ||
      width > 4500 ||
      height > 4500 ||
      bitDepth !== 8 ||
      (colorType !== 2 && colorType !== 6) ||
      idatChunks.length === 0
    ) {
      return null;
    }

    const channels: 3 | 4 = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = width * channels;
    const pixels = new Uint8Array(height * stride);

    for (let y = 0; y < height; y++) {
      const rowIn = y * (stride + 1);
      if (rowIn + stride >= raw.length) break;
      const filter = raw[rowIn];
      const dataIn = rowIn + 1;
      const rowOut = y * stride;

      for (let i = 0; i < stride; i++) {
        const x = raw[dataIn + i];
        const a = i >= channels ? pixels[rowOut + i - channels] : 0;
        const b = y > 0 ? pixels[rowOut - stride + i] : 0;
        const c = y > 0 && i >= channels ? pixels[rowOut - stride + i - channels] : 0;
        let val = x;
        if (filter === 1) val = (x + a) & 0xff;
        else if (filter === 2) val = (x + b) & 0xff;
        else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) val = (x + paethPredictor(a, b, c)) & 0xff;
        pixels[rowOut + i] = val;
      }
    }

    return detectRrBoxFromRgba(pixels, width, height, channels);
  } catch {
    return null;
  }
}
