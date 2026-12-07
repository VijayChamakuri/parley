import {
  ANSWER_STAGES,
  type Benchmark,
  cacheLine,
  DETAILED_WATERFALL_STAGES,
  PATHS,
  TOOL_STAGES,
  WATERFALL_STAGES,
} from "./markdown";

const COLORS = ["#165D91", "#06745B", "#62509F", "#A34D0C"] as const;
const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function waterfallSvg(report: Benchmark): string {
  let cumulative = 0;
  const { waterfall, waterfall_detail: detail } = report.summary;
  const metrics = detail
    ? [
        ...DETAILED_WATERFALL_STAGES.map(([key, label]) => ({ label, ...detail[key] })),
        { label: "Transport", ...waterfall.transport },
      ]
    : WATERFALL_STAGES.map(([key, label]) => ({ label, ...waterfall[key] }));
  const stages = metrics.map(({ label, p50, n }) => {
    const from = cumulative;
    cumulative += p50 ?? 0;
    return { label, from, to: cumulative, p50, n };
  });
  if (detail) {
    for (const [key, label] of TOOL_STAGES) {
      const { p50, n } = detail[key];
      stages.push({ label, from: 0, to: p50 ?? 0, p50, n });
    }
  }
  // ADR 0008: whole-turn latency by answer path, also from zero.
  const byPath = report.summary.turn_latency_by_path;
  if (byPath) {
    for (const [key, label] of PATHS) {
      const { p50, n } = byPath[key];
      stages.push({
        label: label.replace("Turn latency, ", "Turn: "),
        from: 0,
        to: p50 ?? 0,
        p50,
        n,
      });
    }
  }
  // ADR 0009: time to the answer's first audio, also from zero.
  const answer = report.summary.answer_latency_ms;
  if (answer && answer.n > 0) {
    stages.push({
      label: "Time to answer",
      from: 0,
      to: answer.p50 ?? 0,
      p50: answer.p50,
      n: answer.n,
    });
  }
  const answerWaterfall = report.summary.answer_waterfall;
  if (answerWaterfall) {
    for (const [path] of PATHS) {
      for (const [key, label] of ANSWER_STAGES) {
        const { p50, n } = answerWaterfall[path][key];
        if (n > 0)
          stages.push({
            label: `${path.replaceAll("_", " ")} · ${label}`,
            from: 0,
            to: p50 ?? 0,
            p50,
            n,
          });
      }
    }
  }
  const cache = report.summary.cache;
  const height = 288 + 44 * (stages.length - WATERFALL_STAGES.length);
  const lower = Math.min(0, ...stages.map((s) => s.to));
  const upper = Math.max(1, ...stages.map((s) => s.to));
  const barStart = answerWaterfall ? 340 : detail ? 260 : 221;
  const position = (ms: number) =>
    barStart + Math.round(((ms - lower) * (621 - barStart)) / (upper - lower));
  const rows = stages.map((stage, i) => {
    const y = 94 + i * 44;
    const from = position(stage.from);
    const to = position(stage.to);
    const bar =
      stage.p50 === null
        ? ""
        : `<rect x="${Math.min(from, to)}" y="${y - 16}" width="${Math.max(2, Math.abs(to - from))}" height="22" rx="3" fill="${i < metrics.length ? COLORS[i % COLORS.length] : "#4C6073"}"/>`;
    return (
      `    <text x="24" y="${y}">${stage.label}</text>${bar}` +
      `<text x="679" y="${y}" text-anchor="end">${stage.p50 === null ? "—" : `${stage.p50} ms`}</text>` +
      `<text x="750" y="${y}" text-anchor="end">n=${stage.n}</text>`
    );
  });
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 780 ${height}" role="img" aria-labelledby="title desc">`,
    `  <title id="title">Turn latency waterfall — ${xml(report.run_id)}</title>`,
    '  <desc id="desc">Nearest-rank median latency by stage. Each row includes its sample count.</desc>',
    `  <rect width="780" height="${height}" rx="10" fill="#F7FAFC"/>`,
    '  <g font-family="system-ui,sans-serif" fill="#152D45">',
    `    <text x="24" y="34" font-size="22" font-weight="700">Turn latency waterfall — ${xml(report.run_id)}</text>`,
    `    <text x="24" y="55" font-size="13">Gateway timings · nearest-rank medians${
      cache ? ` · prompt cache: ${xml(cacheLine(cache))}` : ""
    }</text>`,
    "  </g>",
    '  <g font-family="system-ui,sans-serif" font-size="14" fill="#152D45">',
    `    <path d="M${position(0)} 71 V${height - 42}" stroke="#A7B6C5" stroke-dasharray="3 3"/>`,
    ...rows,
    `    <text x="24" y="${height - 19}" font-size="12">${
      byPath
        ? "Stage medians are computed separately. Tool and whole-turn bars start at zero and can overlap the response stages."
        : detail
          ? "Stage medians are computed separately. Tool bars start at zero and can overlap the response stages."
          : "Stage medians are computed separately. Bar offsets sum the preceding medians."
    }</text>`,
    "  </g>",
    "</svg>",
    "",
  ].join("\n");
}
