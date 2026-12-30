// Small bitmap font shared by the synthetic scores and scaled game frames.
const glyphs = {
  1: ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  7: ["11111", "00001", "00010", "00100", "00100", "01000", "01000"],
  8: ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
};

export function drawScoreText(rgba, w, x, y, text, scale = 2) {
  for (const ch of text) {
    if (ch === " ") { x += 5 * scale; continue; }
    glyphs[ch].forEach((row, r) => {
      for (let c = 0; c < row.length; c++) {
        if (row[c] === "0") continue;
        for (let dy = 0; dy < scale; dy++) {
          const offset = ((y + r * scale + dy) * w + x + c * scale) * 4;
          for (let dx = 0; dx < scale; dx++) rgba.fill(245, offset + dx * 4, offset + dx * 4 + 3);
        }
      }
    });
    x += 6 * scale;
  }
}
