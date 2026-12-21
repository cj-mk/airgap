// Draws docs/benchmark.svg from docs/benchmark.json (no dependencies).
//   node bench/chart.mjs [in.json out.svg]
import { readFileSync, writeFileSync } from "node:fs";

const IN = process.argv[2] ?? new URL("../docs/benchmark.json", import.meta.url), OUT = process.argv[3] ?? new URL("../docs/benchmark.svg", import.meta.url);
const d = JSON.parse(readFileSync(IN));
const C = { surface: "#ffffff", ink: "#191919", ink2: "#666666", grid: "#e7e7e7", now: "#257de0", old: "#9b9b9b", two: "#f47230" };
const W = 900, H = 1110;
const NAMES = { robust: "Robust", quiet: "Quiet", party: "Party", fast: "Fast", turbo: "Turbo", ultra: "Ultra" };
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");
const minus = v => String(v).replace("-", "−");
const text = (x, y, s, { size = 11.5, fill = C.ink2, anchor = "start", weight = 400 } = {}) => `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" text-anchor="${anchor}" font-weight="${weight}">${esc(s)}</text>`;
const heading = (x, y, title, sub) => text(x, y, title, { size: 14, fill: C.ink, weight: 600 }) + text(x, y + 17, sub);
const dot = (x, y, fill) => `<circle cx="${x}" cy="${y}" r="5" fill="${fill}" stroke="${C.surface}" stroke-width="2"/>`;
const line = (pts, color) => `<polyline fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.map(p => p.join(",")).join(" ")}"/>` + pts.map(([x, y]) => dot(x, y, color)).join("");
const legend = (x, y, items) => { let out = ""; for (const [label, color] of items) { out += dot(x + 5, y - 4, color) + text(x + 15, y, label, { size: 12, fill: C.ink }); x += 34 + label.length * 6.4; } return out; };

let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
<rect width="${W}" height="${H}" fill="${C.surface}"/>`;
svg += text(20, 30, "AirGap 3.0 in a simulated room, compared with 2.9", { size: 17, fill: C.ink, weight: 600 });
svg += text(20, 50, `${d.trials} messages of ${d.messageChars} characters per point; ${d.totalWrongDecodes} wrong messages accepted in ${d.totalTrials.toLocaleString("en")} trials`, { size: 12 });

// 1. Noise: how weak a signal each mode still copes with.
{
  const x0 = 90, w = 720, y0 = 150, step = 32, lo = -24, hi = 8, X = v => x0 + ((v - lo) / (hi - lo)) * w;
  const rows = Object.entries(d.efficiency), bottom = y0 + step * rows.length - 8;
  svg += heading(20, 88, "Noise: the weakest signal each mode can be heard at", "signal-to-noise ratio (dB) where 90% of messages arrive; further left is better") + legend(640, 88, [["v2.9", C.old], ["v3.0", C.now]]);
  for (let v = lo; v <= hi; v += 4) svg += `<line x1="${X(v)}" x2="${X(v)}" y1="${y0 - 20}" y2="${bottom}" stroke="${C.grid}"/>` + text(X(v), bottom + 17, minus(v), { size: 11, anchor: "middle" });
  rows.forEach(([k, e], i) => {
    const y = y0 + i * step, a = e.thresholdSnrDb, b = e.v29SnrDb;
    svg += text(x0 - 14, y + 4, NAMES[k], { size: 12.5, fill: C.ink, anchor: "end" });
    if (a == null) return;
    svg += `<line x1="${X(a)}" x2="${X(b)}" y1="${y}" y2="${y}" stroke="${C.grid}" stroke-width="4" stroke-linecap="round"/>` + dot(X(b), y, C.old) + dot(X(a), y, C.now);
    svg += text(X(b) + 12, y + 4, `${e.gainDb.toFixed(1)} dB better`, { size: 12, fill: C.ink });
  });
}

/** A success-rate panel: series = [[label, colour, [[x, y]…]]…]. */
function panel({ x0, y0, w = 340, h = 150, title, sub, series, xLabel, every = 1 }) {
  const xs = [...new Set(series.flatMap(s => s[2].map(p => p[0])))].sort((a, b) => a - b), lo = xs[0], hi = xs[xs.length - 1];
  const X = v => x0 + ((v - lo) / (hi - lo)) * w, Y = v => y0 + h - v * h;
  let g = heading(x0 - 40, y0 - 62, title, sub) + legend(x0 - 40, y0 - 22, series.map(s => [s[0], s[1]]));
  for (const v of [0, 0.5, 1]) g += `<line x1="${x0}" x2="${x0 + w}" y1="${Y(v)}" y2="${Y(v)}" stroke="${C.grid}"/>` + text(x0 - 10, Y(v) + 4, `${v * 100}%`, { size: 11, anchor: "end" });
  xs.filter((_, i) => (xs.length - 1 - i) % every === 0).forEach(v => (g += text(X(v), y0 + h + 18, minus(v), { size: 11, anchor: "middle" })));
  g += text(x0 + w / 2, y0 + h + 36, xLabel, { anchor: "middle" });
  for (const [, color, pts] of series) g += line(pts.map(([x, y]) => [X(x), Y(y)]), color);
  return g;
}

// 2. Echo.
["fast", "robust"].forEach((k, i) => {
  svg += panel({ x0: 60 + i * 450, y0: 460, title: `Echo: ${NAMES[k]} mode`, sub: "messages delivered; RT60 0.7 s, SNR 10 dB", xLabel: "← more echo · direct-to-reverb ratio (dB)", series: [["v2.9", C.old, [...d.v29.echo[k]].sort((a, b) => a[0] - b[0])], ["v3.0", C.now, d.echo[k].map(r => [r.drrDb, r.success])]] });
});
// 3. Combining re-sent copies.
["fast", "turbo"].forEach((k, i) => {
  svg += panel({ x0: 60 + i * 450, y0: 740, title: `Re-sending a lost chunk: ${NAMES[k]} mode`, sub: "chunks delivered; the second copy is decoded together with the first", xLabel: "signal-to-noise ratio (dB)", series: [["one copy", C.now, d.combine[k].map(r => [r.snrDb, r.one])], ["two tries, not combined", C.old, d.combine[k].map(r => [r.snrDb, r.twoTries])], ["two, combined", C.two, d.combine[k].map(r => [r.snrDb, r.two])]] });
});
// 4. Shannon.
{
  const x0 = 90, y0 = 1000, w = 600, step = 14, rows = Object.entries(d.efficiency).filter(([, e]) => e.fractionOfShannon != null), max = Math.max(0.2, ...rows.map(([, e]) => e.fractionOfShannon));
  svg += heading(20, y0 - 34, "Speed as a share of the Shannon limit", "the most any scheme could carry at the SNR where that mode still delivers 90% (all overheads included)");
  rows.forEach(([k, e], i) => {
    const y = y0 + i * (step + 3), bw = (e.fractionOfShannon / max) * w;
    svg += text(x0 - 14, y + step - 3, NAMES[k], { size: 12.5, fill: C.ink, anchor: "end" });
    svg += `<path d="M${x0} ${y}h${bw - 4}q4 0 4 4v${step - 8}q0 4 -4 4h${-(bw - 4)}z" fill="${C.now}"/>`;
    svg += text(x0 + bw + 8, y + step - 3, `${(100 * e.fractionOfShannon).toFixed(0)}%`, { size: 12, fill: C.ink });
  });
}
svg += `</svg>\n`;
writeFileSync(OUT, svg);
console.log(`wrote ${process.argv[3] ?? "docs/benchmark.svg"}`);
