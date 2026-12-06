import { AggregationTemporality, InMemoryMetricExporter } from "@opentelemetry/sdk-metrics";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterEach, describe, expect, it } from "vitest";
import { Telemetry } from "../src/telemetry/otel";
import { NOOP_CALL_TELEMETRY } from "../src/telemetry/types";
import { callerTurn, makeRig, type Rig, TENANT, waitFor } from "./voice-helpers";

// OpenTelemetry (M6): spans per call and turn, stage children, metrics, and
// no PII in any attribute or event.

const CONFIG = {
  OTEL_ENABLED: true,
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:14318",
  OTEL_SERVICE_NAME: "parley-gateway-test",
};

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.session.end();
  rig = undefined;
});

describe("telemetry", () => {
  it("is a no-op unless OTEL_ENABLED=true", () => {
    const t = Telemetry.create({ ...CONFIG, OTEL_ENABLED: false });
    expect(t.enabled).toBe(false);
    expect(t.forCall({ tenantId: TENANT, channel: "browser" })).toBe(NOOP_CALL_TELEMETRY);
  });

  it("exports call and turn spans with stage children and metrics, without PII", async () => {
    const spans = new InMemorySpanExporter();
    const metrics = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const telemetry = Telemetry.create(CONFIG, { spans, metrics, metricIntervalMs: 60_000 });
    rig = await makeRig({
      llm: { reply: () => "Sure, Sam, I'll text 317-555-0100 the details." },
      asr: { transcripts: ["I'm Sam, my number is 317-555-0100."] },
      session: { telemetry: telemetry.forCall({ tenantId: TENANT, channel: "browser" }) },
    });
    callerTurn(rig.session);
    await waitFor(() => rig?.transport.timings().length === 1, { label: "turn" });
    await rig.session.end();
    rig = undefined;
    await telemetry.flush();

    const finished = spans.getFinishedSpans();
    const names = finished.map((s) => s.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "call",
        "turn",
        "asr_final",
        "llm_first_token",
        "tts_first_byte",
        "transport",
      ]),
    );
    const call = finished.find((s) => s.name === "call");
    const turn = finished.find((s) => s.name === "turn");
    expect(call?.attributes).toMatchObject({
      "parley.tenant.id": TENANT,
      "parley.channel": "browser",
    });
    expect(turn?.parentSpanContext?.spanId).toBe(call?.spanContext().spanId);
    expect(turn?.attributes).toMatchObject({ "parley.turn.end_reason": "completed" });

    const exported = JSON.stringify(
      finished.map((s) => ({ attributes: s.attributes, events: s.events, name: s.name })),
    );
    for (const pii of ["Sam", "555", "0100", "number"]) expect(exported).not.toContain(pii);

    const names2 = metrics
      .getMetrics()
      .flatMap((r) => r.scopeMetrics.flatMap((sm) => sm.metrics.map((m) => m.descriptor.name)));
    expect(names2).toEqual(
      expect.arrayContaining([
        "parley.calls.active",
        "parley.calls",
        "parley.turns",
        "parley.turn.stage.duration",
      ]),
    );
    await telemetry.shutdown();
  });
});
