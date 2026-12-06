"use client";

import {
  AUDIO_CHANNELS,
  AUDIO_ENCODING,
  AUDIO_SAMPLE_RATE,
  type BargeInSource,
  decodeAudioFrame,
  type EndReason,
  type EotTrigger,
  encodeAudioFrame,
  parseWsMessage,
  pcmBytesToInt16,
  type SessionState,
  type TurnTimingsMessage,
  type WsMessage,
} from "@parley/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { AgentPlayer, type MicCapture, startMic } from "./audio";

type Status = "idle" | "connecting" | "live" | "closed" | "error";

interface Line {
  turnIdx: number;
  role: "caller" | "agent";
  text: string;
  /** Set on agent lines once the turn ends, unless it completed normally. */
  endReason: EndReason | null;
}

const END_REASON_LABEL: Record<EndReason, string> = {
  completed: "completed",
  barge_in: "interrupted",
  superseded: "replaced by a newer answer",
  provider_error: "provider error",
  call_ended: "call ended",
};

const BARGE_IN_SOURCE_LABEL: Record<BargeInSource, string> = {
  partial: "partial",
  final: "final",
  end_of_turn: "end of turn",
};

const EOT_LABEL: Record<EotTrigger, string> = {
  speech_final: "speech_final",
  silence_timer: "silence timer",
  utterance_end: "utterance end",
};

export function TalkClient({ gatewayUrl }: { gatewayUrl: string }) {
  const [status, setStatus] = useState<Status>("idle");
  const [state, setState] = useState<SessionState | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [partial, setPartial] = useState("");
  const [turns, setTurns] = useState<TurnTimingsMessage[]>([]);
  const [toolCalls, setToolCalls] = useState<
    { seq: number; turnIdx: number; name: string; ok: boolean }[]
  >([]);
  const [error, setError] = useState<string | null>(null);

  const ws = useRef<WebSocket | null>(null);
  const ctx = useRef<AudioContext | null>(null);
  const mic = useRef<MicCapture | null>(null);
  const player = useRef<AgentPlayer | null>(null);
  const agentTurn = useRef<number | null>(null);

  const cleanup = useCallback(() => {
    mic.current?.stop();
    mic.current = null;
    player.current?.flush();
    player.current = null;
    void ctx.current?.close();
    ctx.current = null;
    ws.current = null;
  }, []);

  useEffect(
    () => () => {
      ws.current?.close();
      cleanup();
    },
    [cleanup],
  );

  const onMessage = useCallback((msg: WsMessage) => {
    switch (msg.type) {
      case "session.ready":
        setStatus("live");
        return;
      case "state":
        setState(msg.state);
        return;
      case "transcript.partial":
        setPartial(msg.text);
        return;
      case "transcript.final":
        setPartial("");
        setLines((ls) => [
          ...ls,
          { turnIdx: msg.turnIdx, role: "caller", text: msg.text, endReason: null },
        ]);
        return;
      case "agent.text":
        agentTurn.current = msg.turnIdx;
        setLines((ls) => {
          const last = ls.at(-1);
          if (last?.role === "agent" && last.turnIdx === msg.turnIdx) {
            return [...ls.slice(0, -1), { ...last, text: last.text + msg.delta }];
          }
          return [...ls, { turnIdx: msg.turnIdx, role: "agent", text: msg.delta, endReason: null }];
        });
        return;
      case "playback.stop":
        player.current?.flush();
        return;
      case "turn.timings":
        setTurns((ts) => [...ts, msg]);
        setLines((ls) =>
          ls.map((l) =>
            l.role === "agent" && l.turnIdx === msg.turnIdx
              ? { ...l, endReason: msg.endReason }
              : l,
          ),
        );
        return;
      case "tool.call":
        setToolCalls((ts) => [
          ...ts,
          { seq: ts.length, turnIdx: msg.turnIdx, name: msg.name, ok: msg.ok },
        ]);
        return;
      case "error":
        setError(`${msg.code}: ${msg.message}`);
        return;
    }
  }, []);

  const start = useCallback(async () => {
    setError(null);
    setLines([]);
    setTurns([]);
    setToolCalls([]);
    setPartial("");
    setStatus("connecting");
    // Create the AudioContext inside the click so the browser allows playback.
    const audio = new AudioContext();
    ctx.current = audio;
    player.current = new AgentPlayer(audio);

    const socket = new WebSocket(`${gatewayUrl.replace(/^http/, "ws")}/v1/session`);
    socket.binaryType = "arraybuffer";
    ws.current = socket;

    socket.onopen = async () => {
      // M6: a short-lived token ties this session to the signed-in user's tenant.
      let token: string | undefined;
      try {
        const res = await fetch("/api/talk-token", { cache: "no-store" });
        if (res.ok) token = ((await res.json()) as { token: string | null }).token ?? undefined;
      } catch {
        // The gateway refuses the session without a token when it needs one.
      }
      socket.send(
        JSON.stringify({
          type: "session.start",
          audio: {
            encoding: AUDIO_ENCODING,
            sampleRate: AUDIO_SAMPLE_RATE,
            channels: AUDIO_CHANNELS,
          },
          ...(token ? { token } : {}),
        }),
      );
      try {
        mic.current = await startMic(audio, (samples) => {
          if (socket.readyState === WebSocket.OPEN) socket.send(encodeAudioFrame(samples));
        });
      } catch (e) {
        setError(`Microphone unavailable: ${(e as Error).message}`);
        setStatus("error");
        socket.close();
      }
    };
    socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
      if (typeof event.data === "string") {
        const parsed = parseWsMessage(event.data);
        if (parsed.ok) onMessage(parsed.message);
        return;
      }
      const frame = decodeAudioFrame(new Uint8Array(event.data));
      if (!frame.ok || !player.current) return;
      const startsAt = player.current.play(pcmBytesToInt16(frame.pcm));
      if (startsAt !== null && agentTurn.current !== null) {
        socket.send(
          JSON.stringify({
            type: "playback.started",
            turnIdx: agentTurn.current,
            clientTime: startsAt,
          }),
        );
      }
    };
    socket.onerror = () => setError(`Could not reach the gateway at ${gatewayUrl}.`);
    socket.onclose = () => {
      setStatus((s) => (s === "error" ? s : "closed"));
      cleanup();
    };
  }, [gatewayUrl, onMessage, cleanup]);

  const stop = useCallback(() => {
    const socket = ws.current;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "session.end" }));
    mic.current?.stop();
    mic.current = null;
  }, []);

  const live = status === "live" || status === "connecting";

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={live ? stop : start}
          className={`rounded-full px-5 py-2.5 text-sm font-medium text-white shadow-sm transition ${
            live
              ? "bg-red-600 hover:bg-red-700"
              : "bg-zinc-900 hover:bg-zinc-700 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-300"
          }`}
        >
          {live ? "Stop" : "Start"}
        </button>
        <StateBadge status={status} state={state} />
      </div>

      {error && (
        <p
          role="alert"
          className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200"
        >
          {error}
        </p>
      )}

      <section
        aria-label="Transcript"
        className="flex min-h-40 flex-col gap-3 rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900"
      >
        {lines.length === 0 && !partial && (
          <p className="text-sm text-zinc-500">
            {status === "live" ? "Listening. Say hello." : "The conversation will appear here."}
          </p>
        )}
        {lines.map((l) => (
          <div
            key={`${l.role}-${l.turnIdx}`}
            className={l.role === "caller" ? "self-end text-right" : "self-start"}
          >
            <div className="text-xs text-zinc-500">{l.role === "caller" ? "You" : "Parley"}</div>
            <p
              className={`mt-0.5 max-w-prose rounded-2xl px-3.5 py-2 ${
                l.role === "caller"
                  ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                  : "bg-zinc-100 dark:bg-zinc-800"
              }`}
            >
              {l.text}
              {l.endReason && l.endReason !== "completed" && (
                <span className="ml-1 text-xs text-amber-600 dark:text-amber-400">
                  ({END_REASON_LABEL[l.endReason]})
                </span>
              )}
            </p>
            {l.role === "agent" &&
              toolCalls
                .filter((c) => c.turnIdx === l.turnIdx)
                .map((c) => (
                  <div key={c.seq} className="mt-1 text-xs text-zinc-500">
                    used {c.name.replaceAll("_", " ")}: {c.ok ? "ok" : "failed"}
                  </div>
                ))}
          </div>
        ))}
        {partial && <p className="self-end text-right italic text-zinc-500">{partial}…</p>}
      </section>

      <LatencyOverlay turns={turns} />
    </div>
  );
}

function StateBadge({ status, state }: { status: Status; state: SessionState | null }) {
  const label = status === "live" && state ? state : status;
  const color: Record<string, string> = {
    listening: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300",
    thinking: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300",
    speaking: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300",
    interrupted: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300",
    error: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300",
  };
  return (
    <span
      aria-live="polite"
      className={`rounded-full px-3 py-1 text-sm font-medium ${color[label] ?? "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"}`}
    >
      {label}
    </span>
  );
}

const STAGES = [
  { key: "asrMs", label: "ASR final", color: "bg-sky-500" },
  { key: "llmMs", label: "LLM first token", color: "bg-violet-500" },
  { key: "ttsMs", label: "TTS first byte", color: "bg-amber-500" },
  { key: "transportMs", label: "Transport", color: "bg-emerald-500" },
] as const;

/** Per-turn latency, measured live by the gateway for this session. */
function LatencyOverlay({ turns }: { turns: TurnTimingsMessage[] }) {
  if (turns.length === 0) return null;
  const max = Math.max(1, ...turns.map((t) => t.turnLatencyMs ?? 0));
  return (
    <section
      aria-label="Turn latency"
      className="rounded-xl border border-zinc-200 bg-white p-5 dark:border-zinc-800 dark:bg-zinc-900"
    >
      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-sm font-medium">Turn latency, this session</h2>
        <div className="flex flex-wrap gap-3 text-xs text-zinc-500">
          {STAGES.map((s) => (
            <span key={s.key} className="flex items-center gap-1">
              <span className={`inline-block size-2 rounded-sm ${s.color}`} />
              {s.label}
            </span>
          ))}
        </div>
      </div>
      <ul className="mt-4 flex flex-col gap-3">
        {turns.map((t) => (
          <li key={t.turnIdx} className="flex flex-col gap-1">
            <div className="flex items-baseline justify-between text-sm">
              <span className="text-zinc-500">
                Turn {t.turnIdx}
                <span
                  className={`ml-2 rounded px-1.5 py-0.5 text-xs ${
                    t.endReason === "completed"
                      ? "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                      : "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                  }`}
                >
                  {END_REASON_LABEL[t.endReason]}
                  {t.bargeInSource && ` (by ${BARGE_IN_SOURCE_LABEL[t.bargeInSource]})`}
                </span>
                {t.eotTrigger && (
                  <span className="ml-2 text-xs">end of turn: {EOT_LABEL[t.eotTrigger]}</span>
                )}
              </span>
              <span className="font-mono tabular-nums">
                {t.turnLatencyMs === null ? "no audio" : `${t.turnLatencyMs} ms`}
                {t.toolMs !== null && (
                  <span className="ml-3 text-zinc-500">tools {t.toolMs} ms</span>
                )}
                {t.fillerSpoken && <span className="ml-3 text-zinc-500">filler</span>}
                {t.bargeInLatencyMs !== null && (
                  <span className="ml-3 text-amber-600 dark:text-amber-400">
                    barge-in {t.bargeInLatencyMs} ms
                  </span>
                )}
              </span>
            </div>
            <div className="flex h-3 w-full overflow-hidden rounded bg-zinc-100 dark:bg-zinc-800">
              {STAGES.map((s) => {
                const v = t.stages[s.key];
                if (v === null || v <= 0) return null;
                return (
                  <div
                    key={s.key}
                    className={s.color}
                    style={{ width: `${(v / max) * 100}%` }}
                    title={`${s.label}: ${v} ms`}
                  />
                );
              })}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
