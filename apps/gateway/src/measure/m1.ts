import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import type { Sql } from "@parley/db";
import {
  BARGE_IN_SOURCES,
  type BargeInSource,
  END_REASONS,
  type EndReason,
  EOT_TRIGGERS,
  type EotTrigger,
  type TurnTimings,
  turnLatencyMs,
  waterfallStages,
} from "@parley/shared";
import { summarize } from "./stats";

// Reads agent turns from browser and phone sessions in Postgres. Every number in it comes from stored timestamps.

export type ModeFilter = "real" | "fake" | "all";
export type ChannelFilter = "browser" | "phone" | "all";

const filePrefixes: Record<ChannelFilter, string> = {
  browser: "m1-browser-turns",
  phone: "m3-phone-turns",
  all: "m1-all-turns",
};

export interface M1Options {
  mode: ModeFilter;
  channel?: ChannelFilter;
  /** Only calls started at or after this time. */
  since?: Date;
  command: string;
}

interface Row {
  call_id: string;
  channel: "browser" | "phone";
  call_started_at: Date;
  providers: Record<string, unknown> | null;
  idx: number;
  interrupted: boolean;
  end_reason: EndReason | null;
  eot_trigger: EotTrigger | null;
  barge_in_source: BargeInSource | null;
  t_speech_end: Date | null;
  t_asr_final: Date | null;
  t_llm_first_token: Date | null;
  t_tts_first_byte: Date | null;
  t_playback_start: Date | null;
  t_tool_start: Date | null;
  t_tool_end: Date | null;
  filler_spoken: boolean;
  t_barge_in_start: Date | null;
  t_playback_stop: Date | null;
}

const ms = (d: Date | null) => (d === null ? null : d.getTime());

export async function collectM1Results(sql: Sql, options: M1Options) {
  const channel = options.channel ?? "all";
  const rows = await sql<Row[]>`
    select t.call_id, c.started_at as call_started_at, c.channel, c.providers, t.idx, t.interrupted,
           t.end_reason, t.eot_trigger, t.barge_in_source,
           t.t_speech_end, t.t_asr_final, t.t_llm_first_token, t.t_tts_first_byte,
           t.t_playback_start, t.t_tool_start, t.t_tool_end, t.filler_spoken,
           t.t_barge_in_start, t.t_playback_stop
    from turns t
    join calls c on c.id = t.call_id and c.tenant_id = t.tenant_id
    where c.channel in ('browser', 'phone')
      ${channel === "all" ? sql`` : sql`and c.channel = ${channel}`}
      and t.role = 'agent'
      ${options.mode === "all" ? sql`` : sql`and c.providers->>'mode' = ${options.mode}`}
      ${options.since ? sql`and c.started_at >= ${options.since}` : sql``}
    order by c.started_at, t.idx`;

  const turns = rows.map((r) => {
    const timings: TurnTimings = {
      t_speech_end: ms(r.t_speech_end),
      t_asr_final: ms(r.t_asr_final),
      t_llm_first_token: ms(r.t_llm_first_token),
      t_tts_first_byte: ms(r.t_tts_first_byte),
      t_playback_start: ms(r.t_playback_start),
    };
    const toolStart = ms(r.t_tool_start);
    const toolEnd = ms(r.t_tool_end);
    const bargeStart = ms(r.t_barge_in_start);
    const stop = ms(r.t_playback_stop);
    return {
      call_id: r.call_id,
      channel: r.channel,
      idx: r.idx,
      interrupted: r.interrupted,
      end_reason: r.end_reason,
      eot_trigger: r.eot_trigger,
      barge_in_source: r.barge_in_source,
      providers: r.providers,
      ...timings,
      t_barge_in_start: bargeStart,
      t_playback_stop: stop,
      turn_latency_ms: turnLatencyMs(timings),
      stages_ms: waterfallStages(timings),
      t_tool_start: toolStart,
      t_tool_end: toolEnd,
      tool_ms: toolStart !== null && toolEnd !== null ? toolEnd - toolStart : null,
      filler_spoken: r.filler_spoken,
      barge_in_latency_ms: bargeStart !== null && stop !== null ? stop - bargeStart : null,
    };
  });

  const toolTimes = turns.flatMap((t) => (t.tool_ms === null ? [] : [t.tool_ms]));
  const latencies = turns.flatMap((t) => (t.turn_latency_ms === null ? [] : [t.turn_latency_ms]));
  const bargeIns = turns.flatMap((t) =>
    t.barge_in_latency_ms === null ? [] : [t.barge_in_latency_ms],
  );
  // Rows written before end_reason existed (first M1 build) count as "unknown".
  type Turn = (typeof turns)[number];
  const countBy = <K extends string>(
    keys: readonly K[],
    pick: (t: Turn) => K | null,
    include: (t: Turn) => boolean = () => true,
  ) => {
    const counts: Record<string, number> = Object.fromEntries(keys.map((k) => [k, 0]));
    counts.unknown = 0;
    for (const t of turns.filter(include)) {
      const key = pick(t) ?? "unknown";
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  };
  const latencyByTrigger = Object.fromEntries(
    [...EOT_TRIGGERS, "unknown"].map((trigger) => [
      trigger,
      summarize(
        turns.flatMap((t) =>
          (t.eot_trigger ?? "unknown") === trigger && t.turn_latency_ms !== null
            ? [t.turn_latency_ms]
            : [],
        ),
      ),
    ]),
  );

  const providerSets = [...new Set(rows.map((r) => JSON.stringify(r.providers)))].map(
    (p) => JSON.parse(p) as unknown,
  );

  return {
    schema: `parley.results.${filePrefixes[channel]}.v1`,
    channel,
    note: "Phone includes local Twilio media simulations. Fixed announcements have no caller speech or LLM timestamps.",
    generated_at: new Date().toISOString(),
    command: options.command,
    git_commit: gitCommit(),
    machine: {
      platform: os.platform(),
      arch: os.arch(),
      cpu: os.cpus()[0]?.model ?? null,
      node: process.version,
    },
    filter: { provider_mode: options.mode, since: options.since?.toISOString() ?? null },
    providers: providerSets,
    definitions: {
      clock: "Gateway Date.now(), epoch milliseconds, stored as timestamptz(3).",
      turn_latency_ms: "t_playback_start - t_speech_end (first agent audio frame sent).",
      stages_ms:
        "asr = t_asr_final - t_speech_end; llm = t_llm_first_token - t_asr_final; tts = t_tts_first_byte - t_llm_first_token; transport = t_playback_start - t_tts_first_byte.",
      barge_in_latency_ms:
        "t_playback_stop - t_barge_in_start (caller speech onset to playback.stop or Twilio clear sent).",
      percentile: "Nearest rank over turns that have the value.",
      end_reason:
        "Why the agent turn ended: completed, barge_in (caller spoke over agent audio; the only case with interrupted = true), superseded (caller ended another turn before any agent audio), provider_error, call_ended. unknown = stored before end_reason existed.",
      tool_ms:
        "t_tool_end - t_tool_start: from the first tool round's start to the last one's end in an agent turn. Reported beside the waterfall, not part of it: tool time falls inside the llm or tts stage. Null when no tool ran.",
      filler_spoken:
        "True if the turn spoke the one-moment filler line while a tool ran. Then t_tts_first_byte and t_playback_start are the filler's, so turn latency measures time to the filler.",
      barge_in_source:
        "What confirmed a barge_in: partial, final or end_of_turn (caller words, at least BARGE_IN_MIN_WORDS, starting after agent playback began). by_barge_in_source counts barge_in turns only; unknown = barge_in rows stored before the column existed.",
      eot_trigger:
        "What ended the caller turn this agent turn answered: speech_final (ASR endpointing), silence_timer (gateway timer after a final segment), utterance_end (ASR word-gap fallback).",
    },
    summary: {
      calls: new Set(turns.map((t) => t.call_id)).size,
      agent_turns: turns.length,
      interrupted_turns: turns.filter((t) => t.interrupted).length,
      by_end_reason: countBy(END_REASONS, (t) => t.end_reason),
      by_eot_trigger: countBy(EOT_TRIGGERS, (t) => t.eot_trigger),
      by_barge_in_source: countBy(
        BARGE_IN_SOURCES,
        (t) => t.barge_in_source,
        (t) => t.end_reason === "barge_in",
      ),
      turn_latency_ms: summarize(latencies),
      turn_latency_ms_by_eot_trigger: latencyByTrigger,
      tool_ms: summarize(toolTimes),
      filler_spoken_turns: turns.filter((t) => t.filler_spoken).length,
      barge_in_latency_ms: summarize(bargeIns),
    },
    turns,
  };
}

export type M1Results = Awaited<ReturnType<typeof collectM1Results>>;

/** The timestamp is in UTC. */
export function resultsFileName(at: Date, channel: ChannelFilter): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}`;
  return `${filePrefixes[channel]}-${stamp}.json`;
}

export function writeM1Results(dir: string, results: M1Results, at = new Date()): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, resultsFileName(at, results.channel));
  writeFileSync(path, `${JSON.stringify(results, null, 2)}\n`);
  return path;
}

function gitCommit(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}
