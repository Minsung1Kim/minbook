export interface DetectedChartBox {
  direction: "LONG" | "SHORT";
  greenY1: number;
  greenY2: number;
  redY1: number;
  redY2: number;
  boxLeftX: number;
  boxRightX: number;
  entryY: number;
  stopY: number;
  targetY: number;
  greenHeightPx: number;
  redHeightPx: number;
  pixelRR: number;
  imageWidth: number;
  imageHeight: number;
}

function findLargestContiguousSpan(
  rowCounts: Int32Array,
  height: number,
  minRowHits: number
): { y1: number; y2: number; heightPx: number } | null {
  const ys: number[] = [];
  for (let y = 0; y < height; y++) {
    if (rowCounts[y] >= minRowHits) ys.push(y);
  }
  if (ys.length === 0) return null;

  let best: number[] = [];
  let cur: number[] = [];
  for (const y of ys) {
    if (cur.length === 0 || y - cur[cur.length - 1] <= 4) {
      cur.push(y);
    } else {
      if (cur.length > best.length) best = cur;
      cur = [y];
    }
  }
  if (cur.length > best.length) best = cur;
  if (best.length < 4) return null;

  return {
    y1: best[0],
    y2: best[best.length - 1],
    heightPx: best[best.length - 1] - best[0],
  };
}

/**
 * Pure RGBA pixel scanner for TradingView / Hyperprop semi-transparent green & red R:R position boxes.
 * Computes exact pixel heights for SL and TP so R:R and seam placement can be verified geometrically.
 */
export function detectRrBoxFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  channels: 3 | 4 = 4
): DetectedChartBox | null {
  if (width < 120 || height < 120) return null;

  const yMin = Math.floor(height * 0.10);
  const yMax = Math.floor(height * 0.90);
  const xMin = Math.floor(width * 0.06);
  const xMax = Math.floor(width * 0.90);
  const minRowHits = Math.max(18, Math.round(width * 0.02));

  const gRowCounts = new Int32Array(height);
  const rRowCounts = new Int32Array(height);

  for (let y = yMin; y < yMax; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * channels;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];

      // Dark/semi-transparent green/teal profit zone fill (supports both TradingView teal [11,27,25] and pure dark green)
      if (g - r >= 6 && g >= 16 && g <= 105 && r <= 55 && b <= 95) {
        gRowCounts[y]++;
      }
      // Dark/semi-transparent red/crimson stop zone fill
      if (r - g >= 6 && r - b >= 6 && r >= 22 && r <= 120 && g <= 55 && b <= 55) {
        rRowCounts[y]++;
      }
    }
  }

  const green = findLargestContiguousSpan(gRowCounts, height, minRowHits);
  const red = findLargestContiguousSpan(rRowCounts, height, minRowHits);
  if (!green || !red || green.heightPx < 6 || red.heightPx < 6) {
    return null;
  }

  // Verify the green and red rectangles are adjacent vertically (forming one R:R Position tool)
  const longGap = Math.abs(red.y1 - green.y2);
  const shortGap = Math.abs(green.y1 - red.y2);

  let direction: "LONG" | "SHORT";
  let entryY: number;
  let stopY: number;
  let targetY: number;

  if (longGap <= 12 && green.y1 < red.y1) {
    direction = "LONG";
    entryY = Math.round((green.y2 + red.y1) / 2);
    targetY = green.y1;
    stopY = red.y2;
  } else if (shortGap <= 12 && red.y1 < green.y1) {
    direction = "SHORT";
    entryY = Math.round((red.y2 + green.y1) / 2);
    targetY = green.y2;
    stopY = red.y1;
  } else {
    return null;
  }

  // Find horizontal bounds (boxLeftX .. boxRightX) using rows inside the detected box
  const topY = Math.min(green.y1, red.y1);
  const botY = Math.max(green.y2, red.y2);
  const colHits = new Int32Array(width);

  for (let y = topY; y <= botY; y++) {
    for (let x = xMin; x < xMax; x++) {
      const idx = (y * width + x) * channels;
      const r = rgba[idx];
      const g = rgba[idx + 1];
      const b = rgba[idx + 2];
      const isBoxPx =
        (g - r >= 6 && g >= 16 && g <= 105 && r <= 55 && b <= 95) ||
        (r - g >= 6 && r - b >= 6 && r >= 22 && r <= 120 && g <= 55 && b <= 55);
      if (isBoxPx) colHits[x]++;
    }
  }

  const minColThreshold = Math.max(8, Math.round((botY - topY) * 0.25));
  let boxLeftX = xMax;
  let boxRightX = xMin;
  for (let x = xMin; x < xMax; x++) {
    if (colHits[x] >= minColThreshold) {
      if (x < boxLeftX) boxLeftX = x;
      if (x > boxRightX) boxRightX = x;
    }
  }
  if (boxRightX <= boxLeftX) {
    boxLeftX = Math.floor(width * 0.25);
    boxRightX = Math.floor(width * 0.40);
  }

  const greenHeightPx = Math.max(1, Math.abs(targetY - entryY));
  const redHeightPx = Math.max(1, Math.abs(stopY - entryY));
  const pixelRR = Math.round((greenHeightPx / redHeightPx) * 100) / 100;

  return {
    direction,
    greenY1: green.y1,
    greenY2: green.y2,
    redY1: red.y1,
    redY2: red.y2,
    boxLeftX,
    boxRightX,
    entryY,
    stopY,
    targetY,
    greenHeightPx,
    redHeightPx,
    pixelRR,
    imageWidth: width,
    imageHeight: height,
  };
}

/**
 * Browser helper: loads a chart image into Canvas, detects the green/red R:R rectangle,
 * and builds a zoomed crop with crisp horizontal guide lines extending straight into the right price axis
 * plus a vertical guide line dropping to the bottom time axis.
 */
export async function buildRulerAnnotatedChart(
  imageSrc: string
): Promise<{ box: DetectedChartBox | null; annotatedImageBase64: string | null }> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { box: null, annotatedImageBase64: null };
  }

  let objectUrl: string | null = null;
  try {
    let loadUrl = imageSrc;
    if (!imageSrc.startsWith("data:")) {
      const res = await fetch(imageSrc);
      if (!res.ok) return { box: null, annotatedImageBase64: null };
      const blob = await res.blob();
      objectUrl = URL.createObjectURL(blob);
      loadUrl = objectUrl;
    }

    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not load chart image for ruler annotation"));
      el.src = loadUrl;
    });

    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (w < 120 || h < 120) return { box: null, annotatedImageBase64: null };

    const fullCanvas = document.createElement("canvas");
    fullCanvas.width = w;
    fullCanvas.height = h;
    const fctx = fullCanvas.getContext("2d");
    if (!fctx) return { box: null, annotatedImageBase64: null };
    fctx.drawImage(img, 0, 0, w, h);

    const imgData = fctx.getImageData(0, 0, w, h);
    const box = detectRrBoxFromRgba(imgData.data, w, h, 4);
    if (!box) {
      return { box: null, annotatedImageBase64: null };
    }

    // Crop out left sidebar and top browser chrome while keeping the R:R box, bottom time axis, and right price scale
    const cropX = Math.max(0, box.boxLeftX - Math.round(w * 0.08));
    const cropY = Math.max(0, Math.min(box.targetY, box.stopY) - Math.round(h * 0.14));
    const cropW = w - cropX;
    const cropH = h - cropY;

    const scale = cropW < 950 ? 1.5 : 1.0;
    const out = document.createElement("canvas");
    out.width = Math.round(cropW * scale);
    out.height = Math.round(cropH * scale);
    const ctx = out.getContext("2d");
    if (!ctx) return { box, annotatedImageBase64: null };

    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(fullCanvas, cropX, cropY, cropW, cropH, 0, 0, out.width, out.height);

    // Draw razor-crisp horizontal ruler guide lines from the R:R box across to the right price axis
    const rightAxisGuard = Math.round((cropW - 76) * scale);
    const startX = Math.max(0, Math.round((box.boxLeftX - cropX) * scale));
    const drawGuide = (origY: number, color: string, label: string) => {
      const py = Math.round((origY - cropY) * scale);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = Math.max(1.5, scale * 1.25);
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(startX, py);
      ctx.lineTo(rightAxisGuard, py);
      ctx.stroke();

      // Solid short pointer notch right next to the price axis ticks
      ctx.setLineDash([]);
      ctx.lineWidth = Math.max(2, scale * 1.5);
      ctx.beginPath();
      ctx.moveTo(rightAxisGuard - 10, py);
      ctx.lineTo(rightAxisGuard + 6, py);
      ctx.stroke();

      ctx.fillStyle = color;
      ctx.font = `bold ${Math.round(11 * scale)}px monospace`;
      ctx.fillText(label, startX + 6, Math.max(14, py - 4));
      ctx.restore();
    };

    drawGuide(box.targetY, "#34d399", "TP");
    drawGuide(box.entryY, "#facc15", "ENTRY");
    drawGuide(box.stopY, "#fb7185", "SL");

    // Draw vertical guide from box left edge down toward bottom time axis
    const vx = Math.round((box.boxLeftX - cropX) * scale);
    ctx.save();
    ctx.strokeStyle = "#38bdf8";
    ctx.lineWidth = Math.max(1.5, scale);
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(vx, Math.round((Math.min(box.targetY, box.stopY) - cropY) * scale));
    ctx.lineTo(vx, out.height - 20);
    ctx.stroke();
    ctx.restore();

    return {
      box,
      annotatedImageBase64: out.toDataURL("image/png"),
    };
  } catch {
    return { box: null, annotatedImageBase64: null };
  } finally {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}
