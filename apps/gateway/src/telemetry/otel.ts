import {
  type Attributes,
  type Counter,
  context,
  type Histogram,
  type Span,
  SpanStatusCode,
  type Tracer,
  trace,
  type UpDownCounter,
} from "@opentelemetry/api";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
} from "@opentelemetry/sdk-metrics";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type SpanExporter,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { CallTelemetry, TurnReport } from "./types";
import { NOOP_CALL_TELEMETRY } from "./types";

// OpenTelemetry for the gateway (M6, ADR 0011). Off unless OTEL_ENABLED=true;
// then spans and metrics go over OTLP/HTTP to the local collector
// (infra/docker-compose.yml, profile observability). Attributes carry ids,
// stages and codes only: tenant id, call id, turn index, end reason, answer
// path, failure stage. Never caller words, names or phone numbers.

export interface TelemetryConfig {
  OTEL_ENABLED: boolean;
  OTEL_EXPORTER_OTLP_ENDPOINT: string;
  OTEL_SERVICE_NAME: string;
}

/** Test hook: in-memory exporters instead of OTLP. */
export interface TelemetryExporters {
  spans: SpanExporter;
  metrics: PushMetricExporter;
  metricIntervalMs?: number;
}

/** Stages of a turn's waterfall (CONTRIBUTING.md section 3), plus tool time. */
const STAGES = [
  ["asr_final", "t_speech_end", "t_asr_final"],
  ["llm_first_token", "t_asr_final", "t_llm_first_token"],
  ["tts_first_byte", "t_llm_first_token", "t_tts_first_byte"],
  ["transport", "t_tts_first_byte", "t_playback_start"],
] as const;

export class Telemetry {
  private constructor(
    private readonly tracer: Tracer | null,
    private readonly providers: { traces: TracerProvider; metrics: MeterProvider } | null,
    private readonly instruments: Instruments | null,
  ) {}

  static disabled(): Telemetry {
    return new Telemetry(null, null, null);
  }

  static create(config: TelemetryConfig, exporters?: TelemetryExporters): Telemetry {
    if (!config.OTEL_ENABLED) return Telemetry.disabled();
    const resource = resourceFromAttributes({ "service.name": config.OTEL_SERVICE_NAME });
    const base = config.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, "");
    const traces = new TracerProvider({
      resource,
      spanProcessors: [
        exporters
          ? new SimpleSpanProcessor({ exporter: exporters.spans })
          : new BatchSpanProcessor({
              exporter: new OTLPTraceExporter({ url: `${base}/v1/traces` }),
            }),
      ],
    });
    const metrics = new MeterProvider({
      resource,
      readers: [
        new PeriodicExportingMetricReader({
          exporter: exporters?.metrics ?? new OTLPMetricExporter({ url: `${base}/v1/metrics` }),
          exportIntervalMillis: exporters?.metricIntervalMs ?? 10_000,
        }),
      ],
    });
    const meter = metrics.getMeter("parley-gateway");
    const instruments: Instruments = {
      activeCalls: meter.createUpDownCounter("parley.calls.active", {
        description: "Calls in progress on this gateway",
      }),
      calls: meter.createCounter("parley.calls", { description: "Calls ended, by status" }),
      turns: meter.createCounter("parley.turns", { description: "Agent turns, by end reason" }),
      failures: meter.createCounter("parley.failures", {
        description: "Provider failures during calls, by stage",
      }),
      drains: meter.createCounter("parley.drains", { description: "Graceful drains started" }),
      voicemails: meter.createCounter("parley.voicemails", {
        description: "Voicemails, by reason",
      }),
      transfers: meter.createCounter("parley.transfers", { description: "Warm transfers" }),
      stageMs: meter.createHistogram("parley.turn.stage.duration", {
        description: "Turn latency by stage",
        unit: "ms",
        advice: {
          explicitBucketBoundaries: [50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000],
        },
      }),
    };
    return new Telemetry(traces.getTracer("parley-gateway"), { traces, metrics }, instruments);
  }

  get enabled(): boolean {
    return this.tracer !== null;
  }

  /** A graceful drain began (index.ts). */
  drainStarted(): void {
    this.instruments?.drains.add(1);
  }

  /** Per-call telemetry; a no-op when disabled. */
  forCall(info: { tenantId: string; channel: "browser" | "phone" | "sim" }): CallTelemetry {
    const tracer = this.tracer;
    const m = this.instruments;
    if (!tracer || !m) return NOOP_CALL_TELEMETRY;
    const base: Attributes = { "parley.tenant.id": info.tenantId, "parley.channel": info.channel };
    let callSpan: Span | null = null;
    let active = false;
    return {
      callStarted(callId) {
        callSpan = tracer.startSpan("call", { attributes: { ...base, "parley.call.id": callId } });
        m.activeCalls.add(1, base);
        active = true;
      },
      turnRecorded(turn) {
        recordTurn(tracer, m, base, callSpan, turn);
      },
      failure(stage) {
        m.failures.add(1, { ...base, "parley.stage": stage });
        callSpan?.addEvent("failure", { "parley.stage": stage });
      },
      voicemail(reason) {
        m.voicemails.add(1, { ...base, "parley.voicemail.reason": reason });
        callSpan?.addEvent("voicemail", { "parley.voicemail.reason": reason });
      },
      transfer() {
        m.transfers.add(1, base);
        callSpan?.addEvent("transfer");
      },
      callEnded(status) {
        if (active) m.activeCalls.add(-1, base);
        active = false;
        m.calls.add(1, { ...base, "parley.call.status": status });
        if (callSpan) {
          callSpan.setAttribute("parley.call.status", status);
          if (status === "failed") callSpan.setStatus({ code: SpanStatusCode.ERROR });
          callSpan.end();
        }
        callSpan = null;
      },
    };
  }

  async shutdown(): Promise<void> {
    if (!this.providers) return;
    await Promise.allSettled([this.providers.traces.shutdown(), this.providers.metrics.shutdown()]);
  }

  /** Push everything recorded so far (tests). */
  async flush(): Promise<void> {
    if (!this.providers) return;
    await this.providers.traces.forceFlush();
    await this.providers.metrics.forceFlush();
  }
}

interface Instruments {
  activeCalls: UpDownCounter;
  calls: Counter;
  turns: Counter;
  failures: Counter;
  drains: Counter;
  voicemails: Counter;
  transfers: Counter;
  stageMs: Histogram;
}

/** One span per agent turn, with a child span per waterfall stage and for tool time. */
function recordTurn(
  tracer: Tracer,
  m: Instruments,
  base: Attributes,
  callSpan: Span | null,
  turn: TurnReport,
): void {
  const attrs: Attributes = {
    ...base,
    "parley.turn.idx": turn.idx,
    "parley.turn.end_reason": turn.endReason,
    ...(turn.latencyDetails.answer_path
      ? { "parley.turn.answer_path": turn.latencyDetails.answer_path }
      : {}),
  };
  m.turns.add(1, { ...base, "parley.turn.end_reason": turn.endReason });
  const t = turn.timings;
  const start = t.t_speech_end ?? t.t_llm_first_token ?? t.t_tts_first_byte ?? t.t_playback_start;
  if (start === null) return;
  const end = t.t_playback_start ?? Date.now();
  const parent = callSpan ? trace.setSpan(context.active(), callSpan) : context.active();
  const span = tracer.startSpan("turn", { attributes: attrs, startTime: start }, parent);
  const ctx = trace.setSpan(parent, span);
  for (const [name, from, to] of STAGES) {
    const a = t[from];
    const b = t[to];
    if (a === null || b === null || b < a) continue;
    tracer.startSpan(name, { attributes: attrs, startTime: a }, ctx).end(b);
    m.stageMs.record(b - a, { ...base, "parley.stage": name });
  }
  if (turn.tToolStart !== null && turn.tToolEnd !== null && turn.tToolEnd >= turn.tToolStart) {
    tracer
      .startSpan("tool_calls", { attributes: attrs, startTime: turn.tToolStart }, ctx)
      .end(turn.tToolEnd);
    m.stageMs.record(turn.tToolEnd - turn.tToolStart, { ...base, "parley.stage": "tools" });
  }
  if (t.t_speech_end !== null && t.t_playback_start !== null) {
    m.stageMs.record(t.t_playback_start - t.t_speech_end, { ...base, "parley.stage": "turn" });
  }
  span.end(end);
}
