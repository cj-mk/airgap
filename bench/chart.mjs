// Draws docs/benchmark.svg from docs/benchmark.json (no dependencies).   node bench/chart.mjs
import { readFileSync, writeFileSync } from "node:fs";

const d = JSON.parse(readFileSync(new URL("../docs/benchmark.json", import.meta.url)));
const C = { surface: "#ffffff", text: "#191919", muted: "#666666", grid: "#e6e6e6", fast: "#257de0", turbo: "#f47230", robust: "#00b894", quiet: "#f2a600", old: "#9b9b9b" };
const W = 900, H = 820;
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

function axes({ x0, y0, w, h, xs, X, Y, yTicks, yFmt, xLabel, title, subtitle }) {
  let g = `<text x="${x0}" y="${y0 - 30}" font-size="14" font-weight="600" fill="${C.text}">${esc(title)}</text>`;
  g += `<text x="${x0}" y="${y0 - 13}" font-size="11.5" fill="${C.muted}">${esc(subtitle)}</text>`;
  for (const v of yTicks) {
    g += `<line x1="${x0}" x2="${x0 + w}" y1="${Y(v)}" y2="${Y(v)}" stroke="${C.grid}"/>`;
    g += `<text x="${x0 - 8}" y="${Y(v) + 4}" font-size="11" fill="${C.muted}" text-anchor="end">${yFmt(v)}</text>`;
  }
  for (const v of xs) g += `<text x="${X(v)}" y="${y0 + h + 17}" font-size="11" fill="${C.muted}" text-anchor="middle">${v}</text>`;
  g += `<text x="${x0 + w / 2}" y="${y0 + h + 36}" font-size="11.5" fill="${C.muted}" text-anchor="middle">${esc(xLabel)}</text>`;
  return g;
}
const line = (pts, X, Y, color, dash = "") =>
  `<polyline fill="none" stroke="${color}" stroke-width="2" ${dash ? `stroke-dasharray="${dash}"` : ""} stroke-linejoin="round" points="${pts.map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}"/>` +
  pts.map(([x, y]) => `<circle cx="${X(x)}" cy="${Y(y)}" r="3.5" fill="${color}" stroke="${C.surface}" stroke-width="2"/>`).join("");
const legend = (x, y, items) => items.map(([label, color], i) => `<rect x="${x + i * 118}" y="${y - 10}" width="12" height="12" rx="2" fill="${color}"/><text x="${x + i * 118 + 17}" y="${y}" font-size="12" fill="${C.text}">${esc(label)}</text>`).join("");

let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui,-apple-system,Segoe UI,Roboto,sans-serif">
<rect width="${W}" height="${H}" fill="${C.surface}"/>
<text x="20" y="30" font-size="17" font-weight="600" fill="${C.text}">AirGap in a simulated room: ${d.trials} messages of ${d.messageChars} characters per point</text>
<text x="20" y="50" font-size="12" fill="${C.muted}">${d.totalWrongDecodes} wrong messages accepted across every trial: failures are always detected and reported, never shown as text</text>`;

// Panel 1: success vs noise
{
  const x0 = 70, y0 = 118, w = 360, h = 210, xs = d.noise.fast.map(r => r.snrDb);
  const X = v => x0 + ((v - xs[0]) / (xs[xs.length - 1] - xs[0])) * w, Y = v => y0 + h - v * h;
  svg += axes({ x0, y0, w, h, xs: xs.filter((_, i) => i % 2 === 0), X, Y, yTicks: [0, 0.25, 0.5, 0.75, 1], yFmt: v => `${v * 100}%`, xLabel: "signal-to-noise ratio (dB) →", title: "Noise", subtitle: "close range: RT60 0.3 s, direct-to-reverb 10 dB" });
  for (const k of ["fast", "turbo", "robust", "quiet"]) svg += line(d.noise[k].map(r => [r.snrDb, r.success]), X, Y, C[k]);
  svg += legend(x0, y0 + h + 62, [["fast", C.fast], ["turbo", C.turbo], ["robust", C.robust]]) + legend(x0, y0 + h + 82, [["quiet", C.quiet]]);
}
// Panel 2: echo
{
  const x0 = 520, y0 = 118, w = 340, h = 210, xs = d.echo[1].map(r => r.drrDb), lo = Math.min(...xs), hi = Math.max(...xs);
  const X = v => x0 + ((v - lo) / (hi - lo)) * w, Y = v => y0 + h - v * h;
  svg += axes({ x0, y0, w, h, xs, X, Y, yTicks: [0, 0.25, 0.5, 0.75, 1], yFmt: v => `${v * 100}%`, xLabel: "direct-to-reverb ratio (dB)  ← more echo", title: "Echo (fast mode)", subtitle: "RT60 0.7 s, SNR 10 dB" });
  svg += line(d.echo[1].map(r => [r.drrDb, r.success]), X, Y, C.old, "5 4") + line(d.echo[2].map(r => [r.drrDb, r.success]), X, Y, C.fast);
  svg += legend(x0, y0 + h + 62, [["no hopping", C.old], ["frequency hopping", C.fast]]);
}
// Panel 3: efficiency vs Shannon
{
  const x0 = 70, y0 = 520, w = 790, h = 220, xmin = -10, xmax = 25, ymin = -2, ymax = 1; // log10 bits/s/Hz
  const X = v => x0 + ((v - xmin) / (xmax - xmin)) * w, Y = v => y0 + h - ((Math.log10(v) - ymin) / (ymax - ymin)) * h;
  svg += axes({ x0, y0, w, h, xs: [-10, -5, 0, 5, 10, 15, 20, 25], X, Y, yTicks: [0.01, 0.1, 1, 10], yFmt: v => `${v}`, xLabel: "in-band SNR where 90% of messages get through (dB)", title: "Efficiency vs the Shannon limit (bits per second per Hz of bandwidth)", subtitle: "curve: C/B = log₂(1 + SNR), the most ANY scheme could carry at that SNR; points: AirGap's actual payload rate, all overheads included" });
  const curve = [];
  for (let s = xmin; s <= xmax; s += 0.5) curve.push([s, Math.log2(1 + 10 ** (s / 10))]);
  svg += `<polyline fill="none" stroke="${C.old}" stroke-width="2" points="${curve.map(([x, y]) => `${X(x)},${Y(y)}`).join(" ")}"/>`;
  svg += `<text x="${X(20.5)}" y="${Y(Math.log2(1 + 10 ** 2.05)) - 8}" font-size="11.5" fill="${C.muted}" text-anchor="end">Shannon limit</text>`;
  // The three FSK modes sit close together, so their labels are stacked to the right with leader lines.
  const slots = { turbo: null, robust: 0, quiet: 1, fast: 2 };
  for (const [k, e] of Object.entries(d.efficiency)) {
    if (e.inbandSnrDb == null) continue;
    const x = X(e.inbandSnrDb), y = Y(e.efficiency);
    const label = `${k}: ${e.goodput.toFixed(0)} bit/s, ${(100 * e.fractionOfShannon).toFixed(0)}% of the limit`;
    if (slots[k] == null) {
      svg += `<text x="${x + 10}" y="${y + 4}" font-size="12" fill="${C.text}">${label}</text>`;
    } else {
      const lx = X(3), ly = Y(0.06) - slots[k] * 17;
      svg += `<polyline fill="none" stroke="${C.muted}" stroke-width="0.8" points="${x},${y} ${lx - 6},${ly - 4}"/>`;
      svg += `<text x="${lx}" y="${ly}" font-size="12" fill="${C.text}">${label}</text>`;
    }
    svg += `<circle cx="${x}" cy="${y}" r="6" fill="${C[k]}" stroke="${C.surface}" stroke-width="2"/>`;
  }
}
svg += `</svg>\n`;
writeFileSync(new URL("../docs/benchmark.svg", import.meta.url), svg);
console.log("wrote docs/benchmark.svg");
