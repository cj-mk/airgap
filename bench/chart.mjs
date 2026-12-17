// Draws docs/benchmark.svg from docs/benchmark.json (no dependencies).   node bench/chart.mjs
import { readFileSync, writeFileSync } from "node:fs";

const d = JSON.parse(readFileSync(new URL("../docs/benchmark.json", import.meta.url)));
const C = { surface: "#ffffff", text: "#191919", muted: "#666666", grid: "#e6e6e6", s1: "#257de0", s2: "#f47230", s3: "#00b894" };
const W = 860, H = 400, panelW = 360, panelH = 230, top = 104;
const esc = s => s.replace(/&/g, "&amp;");

function panel(x0, title, subtitle, xs, xLabel, series, flipX = false) {
  const xmin = Math.min(...xs), xmax = Math.max(...xs);
  const X = v => x0 + ((flipX ? xmax - v : v - xmin) / (xmax - xmin)) * panelW;
  const Y = v => top + panelH - v * panelH;
  let g = `<text x="${x0}" y="${top - 30}" font-size="14" font-weight="600" fill="${C.text}">${esc(title)}</text>`;
  g += `<text x="${x0}" y="${top - 13}" font-size="11.5" fill="${C.muted}">${esc(subtitle)}</text>`;
  for (const v of [0, 0.25, 0.5, 0.75, 1]) {
    g += `<line x1="${x0}" x2="${x0 + panelW}" y1="${Y(v)}" y2="${Y(v)}" stroke="${C.grid}"/>`;
    g += `<text x="${x0 - 8}" y="${Y(v) + 4}" font-size="11" fill="${C.muted}" text-anchor="end">${v * 100}%</text>`;
  }
  for (const v of xs) g += `<text x="${X(v)}" y="${top + panelH + 17}" font-size="11" fill="${C.muted}" text-anchor="middle">${v}</text>`;
  g += `<text x="${x0 + panelW / 2}" y="${top + panelH + 36}" font-size="11.5" fill="${C.muted}" text-anchor="middle">${esc(xLabel)}</text>`;
  for (const s of series) {
    g += `<polyline fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round" points="${s.pts.map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}"/>`;
    for (const [x, y] of s.pts) g += `<circle cx="${X(x)}" cy="${Y(y)}" r="4" fill="${s.color}" stroke="${C.surface}" stroke-width="2"/>`;
  }
  return g;
}

const noiseX = d.noise.fast.map(r => r.snrDb);
const noiseSeries = [["fast", C.s1], ["robust", C.s2], ["quiet", C.s3]].map(([k, color]) => ({ color, pts: d.noise[k].map(r => [r.snrDb, r.success]) }));
const echoX = d.echo[1].map(r => r.drrDb);
const echoSeries = [[1, C.s1], [2, C.s2]].map(([k, color]) => ({ color, pts: d.echo[k].map(r => [r.drrDb, r.success]) }));

const legend = (x, y, items) => items.map(([label, color], i) => {
  const xx = x + i * 150;
  return `<rect x="${xx}" y="${y - 10}" width="12" height="12" rx="2" fill="${color}"/><text x="${xx + 17}" y="${y}" font-size="12" fill="${C.text}">${esc(label)}</text>`;
}).join("");

let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
<rect width="${W}" height="${H}" fill="${C.surface}"/>
<text x="20" y="28" font-size="17" font-weight="600" fill="${C.text}">AirGap: share of messages received exactly (simulated room, ${d.trials} messages per point)</text>
<text x="20" y="48" font-size="12" fill="${C.muted}">0 wrong messages accepted across all trials: every failure was detected and reported, never shown as text</text>`;
svg += panel(70, "Noise", "room: RT60 0.4 s, direct-to-reverb 4 dB", noiseX, "signal-to-noise ratio (dB) → louder signal", noiseSeries);
svg += legend(70, H - 12, [["fast", C.s1], ["robust", C.s2], ["quiet", C.s3]]);
svg += panel(480, "Echo (fast mode)", "RT60 0.7 s, SNR 10 dB", echoX, "direct-to-reverb ratio (dB) ← more echo", echoSeries, false);
svg += legend(480, H - 12, [["no hopping", C.s1], ["frequency hopping", C.s2]]);
svg += `</svg>\n`;
writeFileSync(new URL("../docs/benchmark.svg", import.meta.url), svg);
console.log("wrote docs/benchmark.svg");
