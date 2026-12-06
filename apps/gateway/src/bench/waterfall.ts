import { type Benchmark, WATERFALL_STAGES } from "./markdown";

const COLORS = ["#165D91", "#06745B", "#62509F", "#A34D0C"] as const;
const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function waterfallSvg(report: Benchmark): string {
  let cumulative = 0;
  const stages = WATERFALL_STAGES.map(([key, label]) => {
    const { p50, n } = report.summary.waterfall[key];
    const from = cumulative;
    cumulative += p50 ?? 0;
    return { label, from, to: cumulative, p50, n };
  });
  const lower = Math.min(0, ...stages.map((s) => s.to));
  const upper = Math.max(1, ...stages.map((s) => s.to));
  const position = (ms: number) => 221 + Math.round(((ms - lower) * 400) / (upper - lower));
  const rows = stages.map((stage, i) => {
    const y = 94 + i * 44;
    const from = position(stage.from);
    const to = position(stage.to);
    const bar =
      stage.p50 === null
        ? ""
        : `<rect x="${Math.min(from, to)}" y="${y - 16}" width="${Math.max(2, Math.abs(to - from))}" height="22" rx="3" fill="${COLORS[i]}"/>`;
    return (
      `    <text x="24" y="${y}">${stage.label}</text>${bar}` +
      `<text x="679" y="${y}" text-anchor="end">${stage.p50 === null ? "—" : `${stage.p50} ms`}</text>` +
      `<text x="750" y="${y}" text-anchor="end">n=${stage.n}</text>`
    );
  });
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 780 288" role="img" aria-labelledby="title desc">',
    `  <title id="title">Turn latency waterfall — ${xml(report.run_id)}</title>`,
    '  <desc id="desc">Nearest-rank median latency by stage. Each row includes its sample count.</desc>',
    '  <rect width="780" height="288" rx="10" fill="#F7FAFC"/>',
    '  <g font-family="system-ui,sans-serif" fill="#152D45">',
    `    <text x="24" y="34" font-size="22" font-weight="700">Turn latency waterfall — ${xml(report.run_id)}</text>`,
    '    <text x="24" y="55" font-size="13">Gateway timings · nearest-rank medians</text>',
    "  </g>",
    '  <g font-family="system-ui,sans-serif" font-size="14" fill="#152D45">',
    `    <path d="M${position(0)} 71 V246" stroke="#A7B6C5" stroke-dasharray="3 3"/>`,
    ...rows,
    '    <text x="24" y="269" font-size="12">Stage medians are computed separately. Bar offsets sum the preceding medians.</text>',
    "  </g>",
    "</svg>",
    "",
  ].join("\n");
}
