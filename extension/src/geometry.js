export const RANKS = ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
export const PATCH_W = 64;
export const PATCH_H = 80;
export const PATCH_STRIDE = PATCH_W * PATCH_H;
export const PATCH_FLOATS = 3 * PATCH_STRIDE;

export const DIGIT_W = 16;
export const DIGIT_H = 24;
export const TEXT_W = 64;
export const TEXT_H = 24;

const WARM_BOARD_X = [141, 280, 417, 556, 697, 831, 973, 1111, 1251, 1389, 1528, 1666, 1806];
const WARM_BOARD_S = [-32, -26, -23, -15, -10, -5, -1, 4, 10, 18, 23, 28, 31];

export const SHARED_HAND_QUADS = [
  [733, 297, 838, 297, 720, 407, 826, 407],
  [892, 297, 997, 297, 886, 407, 993, 407],
  [1052, 297, 1158, 297, 1052, 407, 1163, 407],
  [1213, 296, 1318, 296, 1225, 407, 1333, 407],
  [672, 883, 845, 860, 681, 1100, 851, 1082],
  [851, 857, 1019, 852, 858, 1080, 1024, 1073],
  [1028, 855, 1198, 860, 1027, 1077, 1194, 1080],
  [1203, 862, 1376, 881, 1188, 1078, 1364, 1104],
];

export const THEIR_HAND_QUADS = SHARED_HAND_QUADS.slice(0, 4);
export const BOARD_QUADS = Array.from({ length: 13 }, (_, i) => {
  const x = WARM_BOARD_X[i] - 3;
  const s = WARM_BOARD_S[i];
  return [x, 539, x + 104, 539, x + s, 659, x + s + 104, 659];
});

function ourCardQuadAt(cx) {
  const d = (cx - 1024) / 175;
  const halfW = 85;
  const hCard = 219;
  const yTop = 854 + 9 * d * d;
  const dyLR = 11 * d;
  const dxTB = -10 * d;
  const l = cx - halfW;
  const r = cx + halfW;
  const t = yTop - dyLR * 0.5;
  const tr = yTop + dyLR * 0.5;
  return [l, t, r, tr, l + dxTB, t + hCard, r + dxTB, tr + hCard];
}

export function ourHandQuads(lockedRightCount) {
  switch (lockedRightCount) {
    case 1: return [719, 892, 1065, 1326].map(ourCardQuadAt);
    case 2: return [719, 892, 1153, 1326].map(ourCardQuadAt);
    case 3: return [719, 980, 1153, 1326].map(ourCardQuadAt);
    case 4: return [807, 980, 1153, 1326].map(ourCardQuadAt);
    default: return SHARED_HAND_QUADS.slice(4, 8);
  }
}

function frameBounds(rgba, w, h) {
  let topBar = 0;
  const xStart = Math.floor(w / 4);
  const xEnd = Math.floor((3 * w) / 4);
  const scanH = Math.min(140, Math.floor(h / 4));
  const minBarHeight = Math.max(6, Math.min(12, Math.round(h * 0.01)));
  let consec = 0;

  const isLightBarRow = (y) => {
    let bright = 0;
    let samples = 0;
    for (let x = xStart; x < xEnd; x += 8) {
      const idx = (y * w + x) * 4;
      const r = rgba[idx], g = rgba[idx + 1], b = rgba[idx + 2];
      const lo = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const hi = r > g ? (r > b ? r : b) : (g > b ? g : b);
      if (lo > 180 && hi - lo < 40) bright++;
      samples++;
    }
    return samples > 0 && bright / samples > 0.65;
  };

  for (let y = 0; y < scanH; y++) {
    if (isLightBarRow(y)) {
      consec++;
      topBar = y + 1;
    } else if (consec >= minBarHeight) {
      break;
    } else if (y > 16) {
      topBar = 0;
      break;
    }
  }
  if (consec < minBarHeight || topBar === scanH) topBar = 0;

  const flatGrayBand = (startY, stepY, minH, limit) => {
    for (const offset of [0, 1, 2]) {
      if (offset >= limit) break;
      const baseY = startY + offset * stepY;
      const samples = [];
      for (let x = xStart; x < xEnd; x += 8) {
        const i = (baseY * w + x) * 4;
        samples.push(Math.min(rgba[i], rgba[i + 1], rgba[i + 2]));
      }
      samples.sort((a, b) => a - b);
      const gray = samples[samples.length >> 1];
      if (gray < 140 || gray > 180) continue;
      const isFlatGray = (y) => {
        let matches = 0, total = 0;
        for (let x = xStart; x < xEnd; x += 8) {
          const i = (y * w + x) * 4;
          const lo = Math.min(rgba[i], rgba[i + 1], rgba[i + 2]);
          const hi = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
          if (hi - lo < 18 && Math.abs(lo - gray) <= 12) matches++;
          total++;
        }
        return matches > total * 0.80;
      };
      if (!isFlatGray(baseY)) continue;
      let count = 1;
      while (offset + count < limit && isFlatGray(baseY + count * stepY)) count++;
      if (offset + count >= minH && offset + count < limit && !isFlatGray(startY + (offset + count + 1) * stepY)) {
        return offset + count;
      }
    }
    return 0;
  };

  // A darkened capture can carry the same neutral window chrome below
  // the normal white threshold. Only trim a flat band attached to the
  // top edge, with an actual transition to different pixels below it.
  if (!topBar) {
    topBar = flatGrayBand(0, 1, minBarHeight, Math.min(scanH - 2, Math.floor(h * 0.09)));
  }

  // A full desktop capture can include a light/gray taskbar independently of the title bar.
  let bottomBar = 0;
  while (bottomBar < scanH && isLightBarRow(h - 1 - bottomBar)) bottomBar++;
  if (bottomBar < minBarHeight || bottomBar === scanH) {
    bottomBar = 0;
    for (const bOffset of [1, 2]) {
      let cnt = 0;
      while (bOffset + cnt < scanH && isLightBarRow(h - 1 - (bOffset + cnt))) cnt++;
      if (cnt >= minBarHeight && bOffset + cnt < scanH) {
        bottomBar = bOffset + cnt;
        break;
      }
    }
    if (!bottomBar) {
      bottomBar = flatGrayBand(h - 1, -1, minBarHeight, Math.min(scanH - 2, Math.floor(h * 0.09)));
    }
  }

  // Detect solid/low-variance dark or colored window chrome at top or bottom
  // edges without altering default bounds unless table card edges confirm it.
  const detectFlatEdgeStrip = (fromBottom) => {
    const startY = fromBottom ? h - 1 : 0;
    const stepY = fromBottom ? -1 : 1;
    const limit = Math.min(scanH - 2, Math.floor(h * 0.09));
    if (limit <= minBarHeight) return 0;
    for (const offset of [0, 1, 2]) {
      if (offset >= limit) break;
      const baseY = startY + offset * stepY;
      const rs = [], gs = [], bs = [];
      for (let x = xStart; x < xEnd; x += 8) {
        const i = (baseY * w + x) * 4;
        rs.push(rgba[i]); gs.push(rgba[i + 1]); bs.push(rgba[i + 2]);
      }
      rs.sort((a, b) => a - b);
      gs.sort((a, b) => a - b);
      bs.sort((a, b) => a - b);
      const mid = rs.length >> 1;
      const mr = rs[mid], mg = gs[mid], mb = bs[mid];
      if (Math.max(mr, mg, mb) < 16) continue;
      const isFlatRow = (y) => {
        let matches = 0, total = 0;
        for (let x = xStart; x < xEnd; x += 8) {
          const i = (y * w + x) * 4;
          if (Math.abs(rgba[i] - mr) <= 14 && Math.abs(rgba[i + 1] - mg) <= 14 && Math.abs(rgba[i + 2] - mb) <= 14) {
            matches++;
          }
          total++;
        }
        return total > 0 && matches > total * 0.80;
      };
      if (!isFlatRow(baseY)) continue;
      let count = 1;
      while (offset + count < limit && isFlatRow(baseY + count * stepY)) count++;
      if (offset + count >= minBarHeight && offset + count < limit &&
          !isFlatRow(startY + (offset + count) * stepY) && !isFlatRow(startY + (offset + count + 1) * stepY)) {
        return offset + count;
      }
    }
    return 0;
  };
  const darkTop = topBar ? 0 : detectFlatEdgeStrip(false);
  const darkBottom = bottomBar ? 0 : detectFlatEdgeStrip(true);

  // Trim 1-2px bright OS window borders around windowed client areas (e.g. 1922x1232 -> 1920x1200).
  let winLeft = 0, winRight = 0, winBottom = 0;
  if (topBar >= minBarHeight && w >= 320 && h >= 240) {
    const lineLum = (x, y) => {
      const i = (y * w + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      return { lo: Math.min(r, g, b), hi: Math.max(r, g, b), lum: (r + g + b) / 3 };
    };
    const isWindowBorderCol = (x, innerX) => {
      const y0 = topBar + 24, y1 = h - 24;
      if (y1 <= y0) return false;
      let hits = 0, total = 0;
      for (let y = y0; y < y1; y += 16) {
        const edge = lineLum(x, y), inner = lineLum(innerX, y);
        if (edge.lo >= 55 && edge.hi - edge.lo <= 45 && edge.lum - inner.lum >= 28) hits++;
        total++;
      }
      return total > 0 && hits / total >= 0.75;
    };
    const isWindowBorderRow = (y, innerY) => {
      const x0 = Math.floor(w / 8), x1 = Math.floor(7 * w / 8);
      if (x1 <= x0) return false;
      let hits = 0, total = 0;
      for (let x = x0; x < x1; x += 16) {
        const edge = lineLum(x, y), inner = lineLum(x, innerY);
        if (edge.lo >= 55 && edge.hi - edge.lo <= 45 && edge.lum - inner.lum >= 28) hits++;
        total++;
      }
      return total > 0 && hits / total >= 0.75;
    };
    for (let k = 0; k < 2; k++) {
      if (winLeft + 4 < w && isWindowBorderCol(winLeft, winLeft + 2)) winLeft++;
      else break;
    }
    for (let k = 0; k < 2; k++) {
      const x = w - 1 - winRight;
      if (x - 4 > winLeft && isWindowBorderCol(x, x - 2)) winRight++;
      else break;
    }
    if (bottomBar === 0) {
      for (let k = 0; k < 2; k++) {
        const y = h - 1 - winBottom;
        if (y - 4 > topBar && isWindowBorderRow(y, y - 2)) winBottom++;
        else break;
      }
    }
  }

  // A dimmed results screen is also nearly black, but the table still has
  // texture. Require a flat band (allowing some video compression noise).
  const blackBand = (start, end, stride) => {
    let dark = 0, total = 0, sum = 0, squares = 0;
    for (let i = start * 4; i < end * 4; i += stride * 4) {
      const v = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
      if (v < 16) {
        dark++;
        sum += v;
        squares += v * v;
      }
      total++;
    }
    return dark > total * 0.92 && squares / dark - (sum / dark) ** 2 <= 1.5 ** 2;
  };
  // Bridge up to two noisy lines only when three flat lines follow.
  const border = (limit, flat) => {
    let end = 0, run = 0;
    for (let i = 0; i < limit && i - end < 5; i++) {
      run = flat(i) ? run + 1 : 0;
      if (run >= 3) end = i + 1;
    }
    return end * 2 >= minBarHeight ? end : 0;
  };
  const rx0 = winLeft + Math.floor((w - winLeft - winRight) / 8);
  const rx1 = w - winRight - Math.floor((w - winLeft - winRight) / 8);
  const rowIsBlack = y => blackBand(y * w + rx0, y * w + rx1, 16);
  const maxTrimY = Math.floor((h - topBar - bottomBar - winBottom) / 4);
  const top = border(maxTrimY, i => rowIsBlack(topBar + i));
  const bottom = border(maxTrimY, i => rowIsBlack(h - bottomBar - winBottom - 1 - i));
  const minY = topBar + top, maxY = h - bottomBar - winBottom - 1 - bottom;
  const inset = Math.floor((maxY - minY) / 8);
  const colIsBlack = x => blackBand((minY + inset) * w + x, (maxY - inset) * w + x, 16 * w);
  const maxTrimX = Math.floor((w - winLeft - winRight) / 4);
  const left = winLeft + border(maxTrimX, i => colIsBlack(winLeft + i));
  const right = winRight + border(maxTrimX, i => colIsBlack(w - 1 - winRight - i));

  return {
    bounds: { x: left, y: minY, w: w - left - right, h: maxY - minY + 1 },
    frame: { x: winLeft, y: topBar, w: w - winLeft - winRight, h: h - topBar - bottomBar - winBottom },
    darkTop,
    darkBottom,
  };
}

export function detectGameBounds(rgba, w, h) {
  return frameBounds(rgba, w, h).bounds;
}

// Several samples per edge keep rank marks, glows and isolated highlights
// from moving a whole row. The opponent's four slots don't move on lock.
function cardEdges(light, vp) {
  const hasEdge = (inside, outside) =>
    inside - outside > 120 || (inside >= 120 && inside - outside >= Math.max(54, inside * 0.32));
  let hits = 0;
  for (const [l, t, r, , bl, b, br] of THEIR_HAND_QUADS) {
    let top = 0, bottom = 0, left = 0, right = 0;
    for (const u of [0.25, 0.5, 0.75]) {
      const x = l + (r - l) * u, bx = bl + (br - bl) * u;
      const y = t - 40 + (b - t) * u;
      const lx = l + (bl - l) * u, rx = r + (br - r) * u;
      if (hasEdge(light(vp, x, t - 34), light(vp, x, t - 46))) top++;
      if (hasEdge(light(vp, bx, b - 46), light(vp, bx, b - 34))) bottom++;
      if (hasEdge(light(vp, lx + 6, y), light(vp, lx - 6, y))) left++;
      if (hasEdge(light(vp, rx - 6, y), light(vp, rx + 6, y))) right++;
    }
    for (const n of [top, bottom, left, right]) if (n >= 2) hits++;
  }
  return hits;
}

export function sideViewport(table, side, lower = false) {
  const vp = table.hud ?? table;
  const dx = vp.hudOffsetX || 0, dy = vp.hudOffsetY || 0;
  if (!dx && !dy) return vp;
  return { x: vp.x + (side === "left" ? -dx : dx), y: vp.y + (lower ? dy : -dy), w: vp.w, h: vp.h };
}

// Score the two bright portrait frames independently of the 3D table.
// All coordinates here exclude the 40 px reference window title.
function portraitEdges(light, layout) {
  const x = 178;
  let hits = 0;
  for (const y of [256, 913]) {
    const vp = sideViewport(layout, "left", y > 576);
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      let n = 0;
      for (const t of [-44, -22, 0, 22, 44]) {
        const sample = d => light(vp, x + dx * d + dy * t, y + dy * d + dx * t);
        const peak = Math.max(sample(66), sample(68), sample(70), sample(72));
        const bg = sample(84);
        if ((peak > 420 && peak - bg > 90) || (peak >= 180 && peak - bg >= Math.max(45, peak * 0.30))) n++;
      }
      if (n >= 3) hits++;
    }
  }
  return hits;
}

// Pin each corner to the game window. A control can extend into one black
// bar, leaving the visible table slightly off-center after trimming.
function edgeHud(frame, size) {
  const dx = (frame.w - size.w) / 2, dy = (frame.h - size.h) / 2;
  const vp = { x: frame.x + dx, y: frame.y + dy, w: size.w, h: size.h };
  if (dx) vp.hudOffsetX = dx;
  if (dy) vp.hudOffsetY = dy;
  return vp;
}

function chooseHud(light, table, candidates) {
  let hud = table;
  const initial = portraitEdges(light, table);
  let best = initial;
  for (const candidate of candidates) {
    if (candidate === table) continue;
    const hits = portraitEdges(light, candidate);
    if (hits >= 3 && hits >= initial + 2 && hits > best) {
      hud = candidate;
      best = hits;
    }
  }
  return table === hud ? table : { ...table, hud };
}

function refineTableViewport(light, table) {
  const baseHits = cardEdges(light, table);
  if (baseHits >= 13) return table;
  const shiftBox = (ox, oy) => {
    const sx = ox * table.w / 2048;
    const sy = oy * table.h / 1152;
    const next = { ...table, x: table.x + sx, y: table.y + sy };
    if (table.hud) {
      next.hud = { ...table.hud, x: table.hud.x + sx, y: table.hud.y + sy };
    }
    return next;
  };
  let bestOx = 0, bestOy = 0, bestHits = baseHits;
  for (const oy of [-16, -8, 0, 8, 16]) {
    for (const ox of [-16, -8, 0, 8, 16]) {
      if (ox === 0 && oy === 0) continue;
      const hits = cardEdges(light, shiftBox(ox, oy));
      if (hits > bestHits) { bestHits = hits; bestOx = ox; bestOy = oy; }
    }
  }
  if (bestHits < 9) return table;
  const cx = bestOx, cy = bestOy;
  for (const oy of [-4, -2, 0, 2, 4]) {
    for (const ox of [-4, -2, 0, 2, 4]) {
      const hits = cardEdges(light, shiftBox(cx + ox, cy + oy));
      if (hits > bestHits) { bestHits = hits; bestOx = cx + ox; bestOy = cy + oy; }
    }
  }
  const fx = bestOx, fy = bestOy;
  for (const oy of [-1, 0, 1]) {
    for (const ox of [-1, 0, 1]) {
      const hits = cardEdges(light, shiftBox(fx + ox, fy + oy));
      if (hits > bestHits) { bestHits = hits; bestOx = fx + ox; bestOy = fy + oy; }
    }
  }
  return (bestHits >= 12 && bestHits >= baseHits + 4) ? shiftBox(bestOx, bestOy) : table;
}

// Several adjacent positions can hit every edge. Center the table in that
// band, then center the HUD separately so small score rows aren't clipped.
function centerTitledWindow(light, match, top, bottom) {
  const radius = Math.ceil(12 * match.w / 2048); // span of the card edge probes
  let lo = match.y, hi = match.y;
  while (lo > top && lo > match.y - radius && cardEdges(light, { ...match, y: lo - 1 }) === 16) lo--;
  while (hi + 1 <= bottom && hi < match.y + radius && cardEdges(light, { ...match, y: hi + 1 }) === 16) hi++;
  const y = (lo + hi) / 2;
  const centered = { ...match, y };
  if (cardEdges(light, centered) !== 16) return match;

  const limit = Math.min(y - top, bottom - y, match.hudOffsetY + radius);
  let first = null, last;
  for (let dy = Math.max(0, match.hudOffsetY - radius); dy <= limit; dy++) {
    centered.hudOffsetY = dy;
    if (portraitEdges(light, centered) !== 8) continue;
    if (dy === 0) return centered;
    first ??= dy;
    last = dy;
  }
  if (first === null) return match;
  centered.hudOffsetY = (first + last) / 2;
  return portraitEdges(light, centered) === 8 ? centered : match;
}

// Window shadows and desktop backgrounds can hide the client bounds. A
// flat stretch of title bar gives the horizontal span even when it blends
// into the game. Verify the table and both portraits independently.
function locateTitledWindow(rgba, w, h, light) {
  const minW = Math.max(480, Math.ceil(w / 4));
  const stride = Math.floor(minW / 2);
  const seen = new Set();
  let best = null, bestHits = 0;
  for (let row = 4; row + minW * 9 / 16 <= h; row += 4) {
    for (let x = stride; x < w; x += stride) {
      const i = (row * w + x) * 4;
      const flat = (u, v = row) => {
        const j = (v * w + u) * 4;
        return Math.abs(rgba[i] - rgba[j]) <= 5 && Math.abs(rgba[i + 1] - rgba[j + 1]) <= 5 &&
          Math.abs(rgba[i + 2] - rgba[j + 2]) <= 5;
      };
      // Only inspect rows near a vertical color change, including dark chrome.
      if (!flat(x, row - 4) || (flat(x, row + 4) && (row < 8 || flat(x, row - 8)))) continue;
      if (!flat(x - 8) || x + 8 >= w || !flat(x + 8)) continue;
      let left = x, right = x + 1;
      while (left > 0 && flat(left - 1)) left--;
      while (right < w && flat(right)) right++;
      x = right - 1;
      const width = right - left, height = width * 9 / 16;
      const key = left * (w + 1) + right;
      if (width < minW || row + height > h || seen.has(key)) continue;
      seen.add(key);
      const step = Math.max(1, Math.round(width / 512));
      for (let y = row; y + height <= h; y += step) {
        const candidate = { x: left, y, w: width, h: height, hudOffsetY: 0 };
        const cards = cardEdges(light, candidate);
        if (cards < 12 || cards + 8 <= bestHits) continue;
        const limit = Math.min(y - row, h - y - height);
        for (let dy = 0; dy <= limit; dy += step) {
          candidate.hudOffsetY = dy;
          const portraits = portraitEdges(light, candidate);
          if (portraits >= 6 && cards + portraits > bestHits) {
            best = { ...candidate };
            bestHits = cards + portraits;
            if (bestHits === 24) return centerTitledWindow(light, best, row, h - height);
          }
        }
      }
    }
  }
  return best;
}

export function detectViewport(rgba, w, h) {
  const { bounds, frame, darkTop, darkBottom } = frameBounds(rgba, w, h);
  const trimmed = bounds.w < frame.w || bounds.h < frame.h;
  const { x: minX, y: minY, w: cw, h: ch } = bounds;
  const fullW = ch * 16 / 9, fullH = cw * 9 / 16;
  const wide = cw > fullW + 2;
  const light = (vp, x, y) => {
    const px = Math.floor(vp.x + x * vp.w / 2048);
    const py = Math.floor(vp.y + y * vp.h / 1152);
    if (px < 0 || py < 0 || px >= w || py >= h) return 0;
    const i = (py * w + px) * 4;
    return rgba[i] + rgba[i + 1] + rgba[i + 2];
  };

  const locateFloatingWindow = () => {
    if (w < 960 || h < 600) return null;
    const minW = Math.max(480, w * 0.38);
    const maxW = w * 0.90;
    const oppCentersU = [785 / 2048, 945 / 2048, 1105 / 2048, 1266 / 2048];
    const oppGapsU = [865 / 2048, 1025 / 2048, 1185 / 2048];
    const ourCentersU = [758 / 2048, 935 / 2048, 1113 / 2048, 1290 / 2048];
    const cardV = 312 / 1152;
    const aboveV = 225 / 1152;
    const ourV = 935 / 1152;
    const pxLight = (px, py) => {
      const ix = px | 0, iy = py | 0;
      if (ix < 0 || iy < 0 || ix >= w || iy >= h) return 0;
      const off = (iy * w + ix) * 4;
      return rgba[off] + rgba[off + 1] + rgba[off + 2];
    };
    const scaleBest = [];
    for (let s = 0; s < 9; s++) {
      const cwScale = minW * Math.pow(maxW / minW, s / 8);
      const chScale = cwScale * 9 / 16;
      if (chScale > h * 0.92) continue;
      const stepX = Math.max(8, Math.round(cwScale * 0.014));
      const stepY = Math.max(6, Math.round(chScale * 0.015));
      const perScale = [];
      for (let fy = 0; fy <= h - chScale; fy += stepY) {
        const yCard = fy + cardV * chScale;
        const yAbove = fy + aboveV * chScale;
        const yOur = fy + ourV * chScale;
        for (let fx = 0; fx <= w - cwScale; fx += stepX) {
          const g0 = pxLight(fx + oppGapsU[0] * cwScale, yCard);
          const g1 = pxLight(fx + oppGapsU[1] * cwScale, yCard);
          const g2 = pxLight(fx + oppGapsU[2] * cwScale, yCard);
          const abv = pxLight(fx + 0.5 * cwScale, yAbove);
          let brightCards = 0, contrast = 0;
          for (let ci = 0; ci < 4; ci++) {
            const cLum = pxLight(fx + oppCentersU[ci] * cwScale, yCard);
            const refGap = ci === 0 ? g0 : (ci === 1 ? Math.max(g0, g1) : (ci === 2 ? Math.max(g1, g2) : g2));
            const diff = cLum - Math.max(refGap, abv);
            if (cLum >= 220 && diff >= 65) { brightCards++; contrast += diff; }
          }
          if (brightCards < 3) continue;
          const sideBg = pxLight(fx + (595 / 2048) * cwScale, yOur);
          let ourBright = 0;
          for (let ci = 0; ci < 4; ci++) {
            const oLum = pxLight(fx + ourCentersU[ci] * cwScale, yOur);
            if (oLum >= 220 && oLum - sideBg >= 50) ourBright++;
          }
          if (ourBright < 2) continue;
          perScale.push({ cand: { x: fx, y: fy, w: cwScale, h: chScale }, score: contrast + ourBright * 150 });
        }
      }
      perScale.sort((a, b) => b.score - a.score);
      const picked = [];
      for (const item of perScale) {
        if (picked.every((k) => Math.abs(k.cand.x - item.cand.x) > cwScale * 0.04 || Math.abs(k.cand.y - item.cand.y) > chScale * 0.04)) {
          picked.push(item);
          if (picked.length >= 3) break;
        }
      }
      scaleBest.push(...picked);
    }
    if (!scaleBest.length) return null;
    const candidates = [];
    for (const item of scaleBest) {
      const b = item.cand;
      let bestH = 0, bestBox = b;
      for (const oy of [-12, 0, 12]) {
        for (const ox of [-16, 0, 16]) {
          const c = { x: b.x + ox * b.w / 2048, y: b.y + oy * b.h / 1152, w: b.w, h: b.h };
          const hits = cardEdges(light, c);
          if (hits > bestH) { bestH = hits; bestBox = c; }
        }
      }
      if (bestH >= 6) candidates.push({ cand: bestBox, hits: bestH });
    }
    if (!candidates.length) return null;
    candidates.sort((a, b) => b.hits - a.hits);
    let bestTable = null, bestCardHits = 0;
    for (const topItem of candidates.slice(0, 4)) {
      const base = topItem.cand;
      for (const sc of [0.95, 0.975, 1.0, 1.025, 1.05]) {
        const nw = base.w * sc, nh = base.h * sc;
        const nx = base.x + (base.w - nw) / 2, ny = base.y + (base.h - nh) / 2;
        if (nx < -20 || ny < -20 || nx + nw > w + 20 || ny + nh > h + 20) continue;
        const refined = refineTableViewport(light, { x: nx, y: ny, w: nw, h: nh });
        const chits = cardEdges(light, refined);
        if (chits > bestCardHits) {
          bestCardHits = chits;
          bestTable = refined;
        }
      }
    }
    if (!bestTable || bestCardHits < 12) return null;
    let bestHud = bestTable, bestPortraitHits = 0;
    for (const hudOffsetY of [0, bestTable.w * 0.03125, bestTable.w * 0.09375]) {
      const hud = hudOffsetY > 0 ? { ...bestTable, hudOffsetX: 0, hudOffsetY } : bestTable;
      const candLayout = hud === bestTable ? bestTable : { ...bestTable, hud };
      const ph = portraitEdges(light, candLayout);
      if (ph > bestPortraitHits) {
        bestPortraitHits = ph;
        bestHud = candLayout;
      }
    }
    return bestPortraitHits >= 4 ? bestHud : null;
  };

  const checkWindow = (layout) => {
    const cards = cardEdges(light, layout);
    const portraits = portraitEdges(light, layout);
    if (cards < 8 || (ch > fullH * 1.15 && portraits < 5)) {
      const titled = locateTitledWindow(rgba, w, h, light);
      if (titled) return titled;
    }
    if (cards < 7 && portraits < 3) return locateFloatingWindow() ?? layout;
    return layout;
  };

  if (!wide && ch <= fullH + 2) {
    let baseTable = bounds;
    if (darkTop > 0 || darkBottom > 0) {
      const iy0 = Math.max(minY, darkTop);
      const iy1 = Math.min(minY + ch, h - darkBottom);
      const ih = iy1 - iy0;
      if (ih >= h * 0.75) {
        const iw16 = ih * 16 / 9;
        const cand = cw > iw16 + 2
          ? { x: minX + (cw - iw16) / 2, y: iy0, w: iw16, h: ih }
          : { x: minX, y: iy0, w: cw, h: ih };
        const baseHits = cardEdges(light, baseTable);
        const candHits = cardEdges(light, cand);
        if (candHits >= 9 && candHits >= baseHits + 3) baseTable = cand;
      }
    }
    const refined = refineTableViewport(light, baseTable);
    const chosen = trimmed ? chooseHud(light, refined, [edgeHud(frame, bounds)]) : refined;
    return checkWindow(chosen);
  }
  const dx = (cw - fullW) / 2, dy = (ch - fullH) / 2;
  const byHeight = { x: minX + dx, y: minY, w: fullW, h: ch };
  const fit = wide ? byHeight : { x: minX, y: minY + dy, w: cw, h: fullH };

  // A window capture can lose its bottom edge. Keep this fit only if both
  // edges of the opponent's cards align better than the centered fit.
  if (wide && fullH <= ch * 1.06) {
    const edgeHits = vp => {
      let hits = 0;
      for (const [l, t, r, , , b] of THEIR_HAND_QUADS) {
        const x = (l + r) / 2;
        if (light(vp, x, t - 35) - light(vp, x, t - 45) > 120) hits++;
        if (light(vp, x, b - 45) - light(vp, x, b - 35) > 120) hits++;
      }
      return hits;
    };
    const cropped = { ...bounds, h: fullH };
    const hits = edgeHits(cropped);
    if (hits >= 5 && hits >= edgeHits(fit) + 2) return cropped;
  }

  // A tall viewport can preserve vertical field of view and crop the sides.
  // Only consider it while the first and last board slots remain visible.
  const anchored = edgeHud(bounds, fit);
  const tables = [bounds];
  if (!wide) {
    if (-dx <= fullW * BOARD_QUADS[0][0] / 2048) tables.push(byHeight);
    if (ch <= fullH * 1.15) {
      tables.push({ x: minX, y: minY + (ch - fullH), w: cw, h: fullH });
      tables.push({ x: minX, y: minY, w: cw, h: fullH });
    }
  }
  if (darkTop > 0 || darkBottom > 0) {
    const iy0 = Math.max(minY, darkTop);
    const iy1 = Math.min(minY + ch, h - darkBottom);
    const ih = iy1 - iy0;
    if (ih >= h * 0.75) {
      const iw16 = ih * 16 / 9;
      if (cw > iw16 + 2) {
        tables.push({ x: minX + (cw - iw16) / 2, y: iy0, w: iw16, h: ih });
      } else {
        const ifh = cw * 9 / 16;
        tables.push({ x: minX, y: iy0 + (ih - ifh) / 2, w: cw, h: ifh });
      }
      if (!wide && ch <= fullH * 1.15) {
        tables.push({ x: minX, y: iy0, w: cw, h: fullH });
        tables.push({ x: minX, y: iy1 - fullH, w: cw, h: fullH });
      }
    }
  }
  let table = wide ? anchored : fit;
  const baseHits = cardEdges(light, table);
  let bestHits = baseHits;
  for (const candidate of tables) {
    const hits = cardEdges(light, candidate);
    if (hits >= 9 && hits >= baseHits + 3 && hits > bestHits) {
      table = candidate;
      bestHits = hits;
    }
  }
  table = refineTableViewport(light, table);

  // Wide windows normally pin the controls to the sides. On taller captures
  // they can move apart vertically. Keep the default unless the frames agree.
  const hudLayouts = [fit, anchored, bounds];
  if (!wide) hudLayouts.push(edgeHud(bounds, byHeight));
  if (trimmed) hudLayouts.push(edgeHud(frame, fit));
  return checkWindow(chooseHud(light, table, hudLayouts));
}

export function gamePoint(vp, x2048, y1192) {
  return [vp.x + (x2048 / 2048) * vp.w, vp.y + ((y1192 - 40) / 1152) * vp.h];
}

export function extractQuadBilinear(rgba, w, h, vp, quad, dx = 0, dy = 0, out = null) {
  const buf = out ?? new Float32Array(PATCH_FLOATS);
  const [l, t, r, tr, bl, bot, br, rb] = quad;
  const inv255 = 1 / 255;
  const maxX = w - 1;
  const maxY = h - 1;
  const c1 = PATCH_STRIDE;
  const c2 = 2 * PATCH_STRIDE;

  for (let row = 0; row < PATCH_H; row++) {
    const v = (row + 0.5) / PATCH_H;
    const xL = l + (bl - l) * v;
    const xR = r + (br - r) * v;
    const yL = t + (bot - t) * v;
    const yR = tr + (rb - tr) * v;
    const rowOff = row * PATCH_W;

    for (let col = 0; col < PATCH_W; col++) {
      const u = (col + 0.5) / PATCH_W;
      const x2048 = xL + (xR - xL) * u + dx;
      const y1192 = yL + (yR - yL) * u + dy;
      let px = vp.x + (x2048 / 2048) * vp.w;
      let py = vp.y + ((y1192 - 40) / 1152) * vp.h;
      if (px < 0) px = 0;
      else if (px > maxX) px = maxX;
      if (py < 0) py = 0;
      else if (py > maxY) py = maxY;

      const x0 = px | 0;
      const y0 = py | 0;
      const x1 = x0 < maxX ? x0 + 1 : maxX;
      const y1 = y0 < maxY ? y0 + 1 : maxY;
      const fx = px - x0;
      const fy = py - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const i00 = (y0 * w + x0) * 4;
      const i10 = (y0 * w + x1) * 4;
      const i01 = (y1 * w + x0) * 4;
      const i11 = (y1 * w + x1) * 4;

      const idx = rowOff + col;
      buf[idx] = (rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11) * inv255;
      buf[c1 + idx] = (rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11) * inv255;
      buf[c2 + idx] = (rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11) * inv255;
    }
  }
  return buf;
}

export function detectOurHandLockedCount(rgba, w, h, vp) {
  const paperRatio = (x0, x1, lumThresh = 0.52, satThresh = 0.42) => {
    let hits = 0, total = 0;
    for (let y = 880; y <= 1070; y += 8) {
      for (let x = x0; x <= x1; x += 4) {
        const [px, py] = gamePoint(vp, x, y);
        const ix = Math.max(0, Math.min(w - 1, Math.round(px)));
        const iy = Math.max(0, Math.min(h - 1, Math.round(py)));
        const off = (iy * w + ix) * 4;
        const r = rgba[off] / 255, g = rgba[off + 1] / 255, b = rgba[off + 2] / 255;
        const lum = (r + g + b) / 3;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum > lumThresh && sat < satThresh) hits++;
        total++;
      }
    }
    return total > 0 ? hits / total : 0;
  };

  const evalLocks = (lumThresh, satThresh) => {
    const leftWing = paperRatio(635, 668, lumThresh, satThresh);
    const rightWing = paperRatio(1380, 1412, lumThresh, satThresh);
    const gaps = [
      { k: 1, score: paperRatio(1162, 1226, lumThresh, satThresh) },
      { k: 2, score: paperRatio(989, 1053, lumThresh, satThresh) },
      { k: 3, score: paperRatio(816, 880, lumThresh, satThresh) },
    ];
    if (rightWing >= 0.45 && leftWing <= 0.22 &&
        gaps.every((g) => g.score >= 0.45) &&
        paperRatio(745, 790, lumThresh, satThresh) >= 0.45) {
      return 4;
    }
    if (Math.min(leftWing, rightWing) < 0.35) return 0;

    gaps.sort((a, b) => a.score - b.score);
    if (gaps[0].score <= 0.35 && gaps[1].score >= 0.45 && gaps[2].score >= 0.45) {
      return gaps[0].k;
    }
    return 0;
  };

  const primary = evalLocks(0.52, 0.42);
  if (primary > 0) return primary;

  const sampleBandLums = (xStart, xEnd, xStep) => {
    const lums = [];
    for (let y = 880; y <= 1070; y += 16) {
      for (let x = xStart; x <= xEnd; x += xStep) {
        const [px, py] = gamePoint(vp, x, y);
        const ix = Math.max(0, Math.min(w - 1, Math.round(px)));
        const iy = Math.max(0, Math.min(h - 1, Math.round(py)));
        const off = (iy * w + ix) * 4;
        lums.push((rgba[off] + rgba[off + 1] + rgba[off + 2]) / (3 * 255));
      }
    }
    lums.sort((a, b) => a - b);
    return lums;
  };

  const handLums = sampleBandLums(700, 1350, 16);
  const bgLums = [...sampleBandLums(575, 605, 8), ...sampleBandLums(1440, 1470, 8)].sort((a, b) => a - b);
  if (!handLums.length || !bgLums.length) return 0;
  const refLum = handLums[Math.floor(handLums.length * 0.75)];
  const bgLum = bgLums[bgLums.length >> 1];
  if (refLum >= 0.18 && refLum < 0.58 && refLum - bgLum >= 0.08) {
    return evalLocks(Math.max(0.18, bgLum + (refLum - bgLum) * 0.55), 0.45);
  }
  return 0;
}

export function cardPatchL1Diff(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 1.0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / a.length;
}

export function cardPatchChanged(a, b, l1Thresh = 0.012, strongThresh = 0.15, strongMinCount = 24) {
  if (!a || !b || a.length !== b.length || a.length === 0) return true;
  let sum = 0;
  let strong = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    sum += d;
    if (d > strongThresh) strong++;
  }
  return (sum / a.length) > l1Thresh || strong >= strongMinCount;
}

export function cyanGlowEnergy(rgba, w, h, vp, x2048, y1192, w2048, h1192) {
  const [x0, y0] = gamePoint(vp, x2048, y1192);
  const [x1, y1] = gamePoint(vp, x2048 + w2048, y1192 + h1192);
  const ix0 = Math.max(0, Math.round(x0)), ix1 = Math.min(w - 1, Math.round(x1));
  const iy0 = Math.max(0, Math.round(y0)), iy1 = Math.min(h - 1, Math.round(y1));
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  let sum = 0, count = 0;
  for (let y = iy0; y <= iy1; y += 2) {
    for (let x = ix0; x <= ix1; x += 2) {
      const off = (y * w + x) * 4;
      const r = rgba[off] / 255, g = rgba[off + 1] / 255, b = rgba[off + 2] / 255;
      const cyan = (g + b) * 0.5 - r;
      if (cyan > 0.14 && Math.max(g, b) > 0.35) sum += cyan;
      count++;
    }
  }
  return count > 0 ? sum / count : 0;
}

export function cropScoreGray(rgba, w, h, vp, x2048, y1192, w2048, h1192, neutral = false) {
  const px0 = Math.max(0, Math.round(vp.x + (x2048 / 2048) * vp.w));
  const py0 = Math.max(0, Math.round(vp.y + ((y1192 - 40) / 1152) * vp.h));
  const px1 = Math.min(w, Math.round(vp.x + ((x2048 + w2048) / 2048) * vp.w));
  const py1 = Math.min(h, Math.round(vp.y + ((y1192 + h1192 - 40) / 1152) * vp.h));
  const cw = Math.max(0, px1 - px0);
  const ch = Math.max(0, py1 - py0);
  const luma = new Float32Array(cw * ch);
  for (let row = 0; row < ch; row++) {
    const sy = py0 + row;
    for (let col = 0; col < cw; col++) {
      const off = (sy * w + (px0 + col)) * 4;
      const r = rgba[off], g = rgba[off + 1], b = rgba[off + 2];
      const low = Math.min(r, g, b);
      luma[row * cw + col] = neutral
        ? (Math.max(r, g, b) - low <= 55 ? low / 255 : 0)
        : (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
  }
  // The glyph classifiers preserve shape when resizing. Undo any stretch
  // before splitting text into digits, just as quad sampling does for cards.
  const width = Math.round(cw * (vp.h * 16) / (vp.w * 9));
  if (width === cw) return { luma, width: cw, height: ch };
  const normalized = new Float32Array(width * ch);
  for (let x = 0; x < width; x++) {
    const sx = Math.max(0, (x + 0.5) * cw / width - 0.5);
    const x0 = Math.floor(sx), x1 = Math.min(cw - 1, x0 + 1), f = sx - x0;
    for (let y = 0; y < ch; y++) {
      normalized[y * width + x] = luma[y * cw + x0] * (1 - f) + luma[y * cw + x1] * f;
    }
  }
  return { luma: normalized, width, height: ch };
}

function sampleGrayBox(luma, W, xa, xb, ya, yb, targetW, targetH, padX, padY) {
  const bw = xb - xa;
  const bh = yb - ya;
  const canvas = new Float32Array(targetH * targetW);
  if (bw <= 0 || bh <= 0) return canvas;
  const innerW = targetW - padX;
  const innerH = targetH - padY;
  const scale = Math.min(innerW / bw, innerH / bh);
  const nw = Math.max(1, Math.min(innerW, Math.round(bw * scale)));
  const nh = Math.max(1, Math.min(innerH, Math.round(bh * scale)));
  const ox = Math.floor((targetW - nw) / 2);
  const oy = Math.floor((targetH - nh) / 2);

  for (let row = 0; row < nh; row++) {
    const sy = Math.max(0, Math.min(bh - 1, ((row + 0.5) / nh) * bh - 0.5));
    const y0 = sy | 0;
    const y1 = y0 < bh - 1 ? y0 + 1 : y0;
    const fy = sy - y0;
    for (let col = 0; col < nw; col++) {
      const sx = Math.max(0, Math.min(bw - 1, ((col + 0.5) / nw) * bw - 0.5));
      const x0 = sx | 0;
      const x1 = x0 < bw - 1 ? x0 + 1 : x0;
      const fx = sx - x0;
      const v00 = luma[(ya + y0) * W + (xa + x0)];
      const v10 = luma[(ya + y0) * W + (xa + x1)];
      const v01 = luma[(ya + y1) * W + (xa + x0)];
      const v11 = luma[(ya + y1) * W + (xa + x1)];
      canvas[(oy + row) * targetW + (ox + col)] =
        v00 * (1 - fx) * (1 - fy) + v10 * fx * (1 - fy) + v01 * (1 - fx) * fy + v11 * fx * fy;
    }
  }

  return canvas;
}

// Enlarge tiny score rows before segmentation. Keep the original brightness
// range so that a blank or low-contrast patch still fails the contrast check.
export function enlargeSmallScore(pixels) {
  const { luma, width: w, height: h } = pixels;
  const scale = h < 24 ? 3 : 2;
  const width = w * scale, height = h * scale;
  return { luma: sampleGrayBox(luma, w, 0, w, 0, h, width, height, 0, 0), width, height };
}

function resizeGrayBox(luma, W, xa, xb, ya, yb, targetW, targetH, padX, padY) {
  const canvas = sampleGrayBox(luma, W, xa, xb, ya, yb, targetW, targetH, padX, padY);
  const sorted = Float32Array.from(canvas).sort();
  const lo = sorted[Math.floor(sorted.length * 0.25)];
  const hi = sorted[sorted.length - 1];
  if (hi - lo > 0.12) {
    const inv = 1 / (hi - lo);
    for (let i = 0; i < canvas.length; i++) {
      let val = (canvas[i] - lo) * inv;
      if (val < 0) val = 0;
      else if (val > 1) val = 1;
      canvas[i] = val;
    }
  }
  return canvas;
}

export function resizeDigitBox(luma, W, xa, xb, ya, yb) {
  return resizeGrayBox(luma, W, xa, xb, ya, yb, DIGIT_W, DIGIT_H, 2, 4);
}

export function resizeTextBox(luma, W, xa, xb, ya, yb) {
  return resizeGrayBox(luma, W, xa, xb, ya, yb, TEXT_W, TEXT_H, 4, 4);
}

export function cropTextPatch64x24(rgba, w, h, vp, x2048, y1192, w2048, h1192) {
  const { luma, width, height } = cropScoreGray(rgba, w, h, vp, x2048, y1192, w2048, h1192);
  return resizeTextBox(luma, width, 0, width, 0, height);
}

export function extractScoreDigitSegments({ luma, width: W, height: H }, relThresh = 0.60, minAbsThresh = 0.50) {
  if (H < 10 || W < 20) return { digitSegments: [], hasFen: false, allCandidates: [] };
  const yTop = Math.floor(H * 0.20);
  const yBot = Math.floor(H * 0.70);
  let mx = 0;
  const bgSamples = [];
  for (let y = yTop; y < yBot; y++) {
    const rowOff = y * W;
    const sampleRow = ((y - yTop) & 1) === 0;
    for (let x = 0; x < W; x++) {
      const v = luma[rowOff + x];
      if (v > mx) mx = v;
      if (sampleRow && (x & 1) === 0) bgSamples.push(v);
    }
  }
  bgSamples.sort((a, b) => a - b);
  const bg = bgSamples.length ? bgSamples[Math.floor(bgSamples.length * 0.25)] : 0;
  if (mx < minAbsThresh || mx - bg < 0.14) return { digitSegments: [], hasFen: false, allCandidates: [] };
  const thresh = Math.max(minAbsThresh, bg + (mx - bg) * relThresh);

  const colHas = new Uint8Array(W);
  for (let x = 0; x < W; x++) {
    for (let y = yTop; y < yBot; y++) {
      if (luma[y * W + x] > thresh) {
        colHas[x] = 1;
        break;
      }
    }
  }

  const segs = [];
  let inSeg = false, s0 = 0;
  for (let cx = 0; cx < W; cx++) {
    if (colHas[cx] && !inSeg) {
      s0 = cx;
      inSeg = true;
    } else if (!colHas[cx] && inSeg) {
      if (cx - s0 >= 1) segs.push([s0, cx]);
      inSeg = false;
    }
  }
  if (inSeg && W - s0 >= 1) segs.push([s0, W]);

  const candidates = [];
  const xMinCut = Math.max(2, Math.floor(W * 0.04));
  const xMaxCut = Math.min(W - 2, Math.ceil(W * 0.96));
  const minBH = Math.max(6, Math.floor(H * 0.22));
  const minThinBH = Math.max(8, Math.floor(H * 0.28));

  for (const [a, b] of segs) {
    if (b < xMinCut || a > xMaxCut) continue;
    let firstY = -1, lastY = -1, maxRowGap = 0;
    for (let y = yTop; y < yBot; y++) {
      let rowHit = false;
      const rowOff = y * W;
      for (let x = a; x < b; x++) {
        if (luma[rowOff + x] > thresh) { rowHit = true; break; }
      }
      if (rowHit) {
        if (firstY < 0) firstY = y;
        if (lastY >= 0) maxRowGap = Math.max(maxRowGap, y - lastY - 1);
        lastY = y;
      }
    }
    if (firstY < 0) continue;
    const ya = Math.max(yTop, firstY - 1);
    const yb = Math.min(yBot, lastY + 2);
    const bh = yb - ya;
    if (bh < minBH) continue;
    if (b - a === 1 && bh < minThinBH) continue;
    const xa = Math.max(0, a - 1);
    const xb = Math.min(W, b + 1);
    candidates.push({
      wFrac: (b - a) / W,
      x1Frac: b / W,
      clipped: firstY <= yTop || a <= 0 || b >= W,
      maxRowGap,
      a,
      b,
      ya,
      yb,
      patch: resizeDigitBox(luma, W, xa, xb, ya, yb),
    });
  }

  if (candidates.length >= 2) {
    const last = candidates[candidates.length - 1];
    if (last.wFrac >= 0.115 && last.x1Frac >= 0.46) {
      return { digitSegments: candidates.slice(0, -1), hasFen: true, allCandidates: candidates };
    }
  }
  const digitSegments = candidates.filter((s) => s.wFrac < 0.115);
  return { digitSegments, hasFen: candidates.some((s) => s.wFrac >= 0.115), allCandidates: candidates };
}

export function portraitViewport(portrait, lower) {
  const sx = portrait.rx / 70;
  const sy = portrait.ry / 70;
  return {
    x: portrait.x - 178 * sx,
    y: portrait.y - (lower ? 913 : 256) * sy,
    w: 2048 * sx,
    h: 1152 * sy,
  };
}

export function rightHudViewport(table, portrait) {
  const base = sideViewport(table, "right", true);
  if (!portrait) return base;
  const sx = portrait.rx / 70;
  const sy = portrait.ry / 70;
  return {
    x: base.x + base.w - 2048 * sx,
    y: base.y + base.h - 1152 * sy,
    w: 2048 * sx,
    h: 1152 * sy,
  };
}

export function detectSingleTradeZone(rgba, w, h, rightVp) {
  const [x0, y0] = gamePoint(rightVp, 1630, 800);
  const [x1, y1] = gamePoint(rightVp, 1805, 960);
  const ix0 = Math.max(0, Math.round(x0)), ix1 = Math.min(w - 1, Math.round(x1));
  const iy0 = Math.max(0, Math.round(y0)), iy1 = Math.min(h - 1, Math.round(y1));
  if (ix1 - ix0 < 12 || iy1 - iy0 < 12) return true;
  const vals = [];
  for (let y = iy0; y <= iy1; y += 2) {
    for (let x = ix0; x <= ix1; x += 2) {
      const off = (y * w + x) * 4;
      vals.push((0.299 * rgba[off] + 0.587 * rgba[off + 1] + 0.114 * rgba[off + 2]) / 255);
    }
  }
  if (vals.length < 16) return true;
  vals.sort((a, b) => a - b);
  const p25 = vals[Math.floor(vals.length * 0.25)];
  const p98 = vals[Math.floor(vals.length * 0.98)];
  return p98 >= 0.30 && (p98 - p25) >= 0.18;
}

export function locateScorePortrait(rgba, w, h, table, lower) {
  const hud = sideViewport(table, "left", lower);
  // Portraits can be smaller than the fitted table and shift independently.
  const unit = hud.h / 1152;
  const [x0, y0] = gamePoint(hud, 178, lower ? 953 : 296);
  const [xTable] = gamePoint(table, 178, lower ? 953 : 296);
  if (unit < 0.2 || !Number.isFinite(x0 + y0)) return null;
  const luminance = (x, y) => {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= w || y >= h) return 0;
    const i = (y * w + x) * 4;
    return (rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3;
  };
  const edgeTick = (x, y, nx, ny, rx, ry, t, thickness) => {
    const px = x + nx * rx + ny * rx * t;
    const py = y + ny * ry + nx * ry * t;
    const tx = nx * thickness, ty = ny * thickness;
    const centerLum = luminance(px, py);
    const hi = Math.max(luminance(px - tx, py - ty), centerLum, luminance(px + tx, py + ty));
    if (hi <= 72) return 0;
    const outside = luminance(px + nx * thickness * 3, py + ny * thickness * 3);
    const inside = luminance(px - nx * thickness * 3, py - ny * thickness * 3);
    const base = Math.min(inside, outside);
    const contrast = hi - base;
    if (contrast > Math.max(24, hi * 0.25) && base < hi * 0.80) {
      return 1 + Math.max(0, centerLum - base) / 255 * 0.08;
    }
    return 0;
  };
  const quickTicks = [-0.48, 0, 0.48];
  const ticks = [-0.72, -0.48, -0.24, 0, 0.24, 0.48, 0.72];
  const edge = (x, y, nx, ny, rx, ry, thickness) => {
    let hits = 0, score = 0;
    for (const t of ticks) {
      const val = edgeTick(x, y, nx, ny, rx, ry, t, thickness);
      if (val > 0) {
        hits++;
        score += val - 1;
      }
    }
    return { hits, score };
  };
  let best = null;
  const aspect = (hud.w / hud.h) * (9 / 16);
  const search = (x, y, rx, ry) => {
    const thickness = Math.max(1, unit * 3);
    let qTop = 0, qBot = 0;
    for (const t of quickTicks) {
      if (edgeTick(x, y, 0, -1, rx, ry, t, thickness) > 0) qTop++;
      if (edgeTick(x, y, 0, 1, rx, ry, t, thickness) > 0) qBot++;
    }
    if (qTop < 2 || qBot < 2) return;
    const eTop = edge(x, y, 0, -1, rx, ry, thickness);
    if (eTop.hits < 4) return;
    const eBot = edge(x, y, 0, 1, rx, ry, thickness);
    if (eBot.hits < 3) return;
    const eLeft = edge(x, y, -1, 0, rx, ry, thickness);
    const eRight = edge(x, y, 1, 0, rx, ry, thickness);
    if (Math.max(eLeft.hits, eRight.hits) < 4 || Math.min(eLeft.hits, eRight.hits) < 2) return;
    const totalHits = eTop.hits + eBot.hits + eLeft.hits + eRight.hits;
    const centerBonus = eTop.score + eBot.score + eLeft.score + eRight.score;
    const rank = totalHits + centerBonus - (Math.abs(x - x0) + Math.abs(y - y0)) / (unit * 120);
    if (!best || rank > best.rank) {
      best = { x, y, rx, ry, rank, edges: [eTop.hits, eBot.hits, eLeft.hits, eRight.hits] };
    }
  };
  const xMin = Math.max(40 * unit, Math.min(x0, xTable) - unit * 82);
  const xMax = Math.min(w * 0.52, Math.max(x0, xTable) + unit * 145);
  const yMin = Math.max(40 * unit, y0 - unit * 185);
  const yMax = Math.min(h - 40 * unit, y0 + unit * 185);
  const step = Math.max(2, Math.round(unit * 5));
  for (let x = xMin; x <= xMax; x += step) {
    for (let y = yMin; y <= yMax; y += step) {
      for (let s = 46; s <= 126; s += 5) search(x, y, s * unit * aspect, s * unit);
    }
  }
  if (!best) return null;
  const med = best;
  const medStep = Math.max(2, Math.round(step / 3));
  for (let dx = -step; dx <= step; dx += medStep) {
    for (let dy = -step; dy <= step; dy += medStep) {
      for (const ds of [-4, -2, 0, 2, 4]) search(med.x + dx, med.y + dy, med.rx + ds * aspect, med.ry + ds);
    }
  }
  const coarse = best;
  for (let dx = -2; dx <= 2; dx++) {
    for (let dy = -2; dy <= 2; dy++) {
      for (let ds = -2; ds <= 2; ds++) search(coarse.x + dx, coarse.y + dy, coarse.rx + ds, coarse.ry + ds);
    }
  }
  return best;
}
