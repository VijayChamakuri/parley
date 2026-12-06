import {
  AGENT_FRAME_SAMPLES,
  AUDIO_CHANNELS,
  AUDIO_ENCODING,
  AUDIO_SAMPLE_RATE,
  type BargeInSource,
  BYTES_PER_SAMPLE,
  EMPTY_TURN_TIMINGS,
  type EndReason,
  type EotTrigger,
  type ErrorCode,
  encodeAudioFrame,
  pcmDurationMs,
  type ServerMessage,
  serializeWsMessage,
  type TurnTimings,
  turnLatencyMs,
  waterfallStages,
} from "@parley/shared";
import type { FastifyBaseLogger } from "fastify";
import { DEFAULT_OUTBOUND, OutboundAudio, type OutboundOptions, type Transport } from "./outbound";
import { DEMO_SYSTEM_PROMPT } from "./prompt";
import type {
  AsrStream,
  LlmMessage,
  Providers,
  TranscriptEvent,
  TtsStream,
} from "./providers/types";
import { SentenceSplitter } from "./sentences";
import { StateMachine } from "./state-machine";
import type { CallStatus, TurnStore } from "./turn-store";

// One live call. Owns the state machine, the provider streams and the outbound
// audio queue. Transport-agnostic: tests drive it with a fake transport.
//
// Clock: every timestamp is Date.now() on the gateway (epoch ms).

export interface CallSessionOptions {
  tenantId: string;
  providers: Providers;
  store: TurnStore;
  transport: Transport;
  log: FastifyBaseLogger;
  systemPrompt?: string;
  outbound?: OutboundOptions;
  /**
   * Extra time to stay "speaking" after the last agent frame is sent, to cover
   * the client's jitter buffer. The gateway estimates when playback ends from
   * the audio it sent; barge-in stays possible until then.
   */
  playbackTailMs?: number;
  /** Caller words needed to interrupt the agent (BARGE_IN_MIN_WORDS). Default 2. */
  bargeInMinWords?: number;
  /**
   * A SpeechStarted onset counts as a barge-in's start only if it is at most
   * this long before the confirming words' first word (BARGE_IN_ONSET_WINDOW_MS).
   * Default 1500.
   */
  bargeInOnsetWindowMs?: number;
  now?: () => number;
}

/** Without a first-word offset, caller words must arrive this long after playback start. */
const NO_OFFSET_GRACE_MS = 300;

/** Caller words held while the agent was speaking, answered once it finishes. */
interface HeldUtterance {
  text: string;
  eotTrigger: EotTrigger;
  speechEnd: number;
  asrFinal: number;
}

type Qualification =
  | { ok: true; words: number }
  | { ok: false; reason: "too_few_words" | "before_playback"; words: number };

interface AgentTurn {
  idx: number;
  /** Everything the caller said since the last agent reply; what this turn answers. */
  callerText: string;
  eotTrigger: EotTrigger;
  text: string;
  timings: TurnTimings;
  abort: AbortController;
  tts: TtsStream | null;
  llmDone: boolean;
  ttsDone: boolean;
  audioMsSent: number;
  finishTimer: NodeJS.Timeout | null;
}

/** Per-frame receipt times, to map ASR audio offsets onto the gateway clock. */
interface FrameReceipt {
  endMs: number;
  receivedAt: number;
}
const MAX_RECEIPTS = 1500; // 30 s of 20 ms frames

export class CallSession {
  readonly sm: StateMachine;
  callId: string | null = null;

  private readonly outbound: OutboundAudio;
  private readonly now: () => number;
  private readonly history: LlmMessage[] = [];
  private asr: AsrStream | null = null;
  private current: AgentTurn | null = null;
  private callerText: string[] = [];
  /** First-word offset of the caller words collected in callerText. */
  private callerStartOffsetMs: number | undefined;
  /** Earliest SpeechStarted onset seen while the agent was audible, not yet confirmed. */
  private bargeInCandidate: number | null = null;
  private held: HeldUtterance[] = [];
  private nextIdx = 0;
  private audioMs = 0;
  private readonly receipts: FrameReceipt[] = [];
  private readonly pending = new Set<Promise<unknown>>();
  private ended = false;

  constructor(private readonly o: CallSessionOptions) {
    this.now = o.now ?? Date.now;
    this.sm = new StateMachine("listening", (state) => this.send({ type: "state", state }));
    this.outbound = new OutboundAudio(
      o.transport,
      (frame) => this.onFrameSent(frame),
      () => this.maybeFinishTurn(),
      o.outbound ?? DEFAULT_OUTBOUND,
    );
  }

  get state() {
    return this.sm.state;
  }

  get outboundStats() {
    return {
      queued: this.outbound.queued,
      peak: this.outbound.peakQueued,
      dropped: this.outbound.dropped,
      sent: this.outbound.sent,
    };
  }

  /** Create the call row, open ASR and tell the client we are ready. */
  async start(): Promise<void> {
    const { providers } = this.o;
    this.callId = await this.o.store.createCall({
      tenantId: this.o.tenantId,
      channel: "browser",
      providers: {
        mode: providers.mode,
        asr: providers.asr.name,
        llm: providers.llm.name,
        llmModel: providers.llm.model,
        tts: providers.tts.name,
      },
    });
    if (this.ended) return;
    this.asr = providers.asr.start({
      onSpeechStarted: (e) => this.onSpeechStarted(e.audioOffsetMs),
      onPartial: (e) => this.onPartial(e),
      onFinal: (e) => this.onFinal(e),
      onEndOfTurn: (e) => this.onEndOfTurn(e.speechEndAudioOffsetMs, e.trigger),
      onError: (error) => this.providerError("asr", error),
    });
    this.send({
      type: "session.ready",
      callId: this.callId,
      audio: { encoding: AUDIO_ENCODING, sampleRate: AUDIO_SAMPLE_RATE, channels: AUDIO_CHANNELS },
    });
    this.send({ type: "state", state: this.sm.state });
    this.o.log.info({ callId: this.callId, providers: providers.mode }, "call started");
  }

  /** Caller audio, already validated. */
  handleAudio(pcm: Uint8Array): void {
    if (!this.asr || this.ended) return;
    this.audioMs += pcmDurationMs(pcm.byteLength);
    this.receipts.push({ endMs: this.audioMs, receivedAt: this.now() });
    if (this.receipts.length > MAX_RECEIPTS) this.receipts.shift();
    this.asr.write(pcm);
  }

  onClientPlaybackStarted(turnIdx: number): void {
    this.o.log.debug({ turnIdx }, "client reported playback started");
  }

  /** End the call. Safe to call more than once. */
  async end(status: CallStatus = "completed"): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    if (this.current) this.stopTurn(this.current, "call_ended");
    this.outbound.clear();
    if (this.sm.state !== "ended") this.sm.to("ended");
    await Promise.allSettled([this.asr?.close(), this.o.providers.tts.close()]);
    await this.idle();
    if (this.callId) await this.track(this.o.store.endCall(this.callId, status));
    this.o.log.info({ callId: this.callId, status }, "call ended");
  }

  /** Wait for pending persistence writes. */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  // ---- ASR events ---------------------------------------------------------
  //
  // Barge-in needs confirmed caller words. SpeechStarted fires on breaths,
  // clicks and noise, and events for the caller's previous utterance can
  // arrive after agent playback has started, so:
  //   - SpeechStarted never stops playback; it only records a candidate onset.
  //   - A partial, final or end of turn interrupts only with at least
  //     bargeInMinWords words whose first word starts after playback started.
  //   - Words that do not qualify at an end of turn are held and answered
  //     once the current agent turn ends.

  /** True once the current agent turn has sent audio: only then can the caller barge in. */
  private agentAudible(): boolean {
    return this.current !== null && this.current.timings.t_playback_start !== null;
  }

  private onSpeechStarted(audioOffsetMs: number | undefined): void {
    if (this.ended || !this.agentAudible()) return;
    const onset =
      audioOffsetMs === undefined ? this.now() : this.audioTimeToClock(audioOffsetMs, "start");
    const playbackStart = this.current?.timings.t_playback_start ?? 0;
    if (onset < playbackStart) {
      this.o.log.debug({ reason: "before_playback" }, "barge-in candidate ignored");
      return;
    }
    // Keep the earliest onset, but replace one too old to belong to this speech.
    if (this.bargeInCandidate === null || onset - this.bargeInCandidate > this.onsetWindowMs()) {
      this.bargeInCandidate = onset;
    }
    this.o.log.debug({ reason: "speech_started_only" }, "barge-in candidate recorded");
  }

  private onPartial({ text, audioStartOffsetMs }: TranscriptEvent): void {
    if (this.ended) return;
    this.send({ type: "transcript.partial", text });
    if (!text.trim() || !this.agentAudible()) return;
    this.tryBargeIn("partial", text, audioStartOffsetMs);
  }

  private onFinal({ text, audioStartOffsetMs }: TranscriptEvent): void {
    if (this.ended || !text.trim()) return;
    if (this.callerText.length === 0) this.callerStartOffsetMs = audioStartOffsetMs;
    this.callerText.push(text);
    if (this.agentAudible()) this.tryBargeIn("final", text, audioStartOffsetMs);
  }

  private onEndOfTurn(speechEndAudioOffsetMs: number | undefined, trigger: EotTrigger): void {
    if (this.ended) return;
    const said = this.callerText.join(" ").trim();
    const startOffset = this.callerStartOffsetMs;
    this.callerText = [];
    this.callerStartOffsetMs = undefined;
    if (!said) return;

    const asrFinal = this.now();
    const speechEnd =
      speechEndAudioOffsetMs === undefined
        ? asrFinal
        : Math.min(asrFinal, this.audioTimeToClock(speechEndAudioOffsetMs, "end"));

    const turn = this.current;
    if (turn && this.agentAudible()) {
      if (!this.tryBargeIn("end_of_turn", said, startOffset)) {
        // Not a confirmed interruption: let the agent finish, then answer.
        this.recordCallerTurn(said, trigger);
        this.held.push({ text: said, eotTrigger: trigger, speechEnd, asrFinal });
        return;
      }
    } else if (turn) {
      // Still thinking: the caller kept talking. Drop the pending answer and
      // answer once, to everything they said since the last agent reply.
      const earlier = turn.callerText;
      this.stopTurn(turn, "superseded");
      const last = this.history.at(-1);
      if (last?.role === "user" && last.content === earlier) this.history.pop();
      this.held.unshift({ text: earlier, eotTrigger: turn.eotTrigger, speechEnd, asrFinal });
    }

    this.recordCallerTurn(said, trigger);
    const answer = [...this.held.map((h) => h.text), said].join(" ");
    this.held = [];
    this.startAgentTurn(answer, trigger, speechEnd, asrFinal);
  }

  /** Check caller words against the barge-in rules; interrupt if they qualify. */
  private tryBargeIn(
    source: BargeInSource,
    text: string,
    audioStartOffsetMs: number | undefined,
  ): boolean {
    const q = this.qualify(text, audioStartOffsetMs);
    if (!q.ok) {
      this.o.log.debug({ source, reason: q.reason, words: q.words }, "barge-in candidate ignored");
      return false;
    }
    const firstWordAt =
      audioStartOffsetMs === undefined
        ? this.now()
        : this.audioTimeToClock(audioStartOffsetMs, "start");
    const turn = this.current;
    if (!turn) return false;
    // Use the SpeechStarted onset only if it is shortly before the words;
    // an older one was a breath or noise earlier in the agent turn.
    const candidate = this.bargeInCandidate;
    const onset =
      candidate !== null &&
      candidate <= firstWordAt &&
      firstWordAt - candidate <= this.onsetWindowMs()
        ? candidate
        : firstWordAt;
    this.o.log.info({ turnIdx: turn.idx, source, words: q.words }, "barge-in");
    this.stopTurn(turn, "barge_in", onset, source);
    return true;
  }

  private onsetWindowMs(): number {
    return this.o.bargeInOnsetWindowMs ?? 1500;
  }

  private qualify(text: string, audioStartOffsetMs: number | undefined): Qualification {
    const words = text.trim().split(/\s+/).filter(Boolean).length;
    if (words < (this.o.bargeInMinWords ?? 2)) return { ok: false, reason: "too_few_words", words };
    const playbackStart = this.current?.timings.t_playback_start;
    if (playbackStart == null) return { ok: false, reason: "before_playback", words };
    const startedAfterPlayback =
      audioStartOffsetMs === undefined
        ? this.now() - playbackStart >= NO_OFFSET_GRACE_MS
        : this.audioTimeToClock(audioStartOffsetMs, "start") >= playbackStart;
    return startedAfterPlayback
      ? { ok: true, words }
      : { ok: false, reason: "before_playback", words };
  }

  // ---- Agent turn ---------------------------------------------------------

  private recordCallerTurn(said: string, eotTrigger: EotTrigger): void {
    const callerIdx = this.nextIdx++;
    this.send({ type: "transcript.final", turnIdx: callerIdx, text: said });
    this.saveTurn({
      idx: callerIdx,
      role: "caller",
      text: said,
      timings: null,
      interrupted: false,
      endReason: null,
      eotTrigger,
      bargeInSource: null,
      tBargeInStart: null,
      tPlaybackStop: null,
    });
  }

  /** Answer caller words that were held while the agent was speaking. */
  private answerHeld(): void {
    const last = this.held.at(-1);
    if (this.ended || this.current || !last) return;
    const answer = this.held.map((h) => h.text).join(" ");
    this.held = [];
    // Timestamps are the caller's real ones, so this turn's latency includes
    // the time spent waiting for the previous agent turn to finish.
    this.startAgentTurn(answer, last.eotTrigger, last.speechEnd, last.asrFinal);
  }

  /** `answer` is everything the agent replies to (caller rows are stored separately). */
  private startAgentTurn(
    answer: string,
    eotTrigger: EotTrigger,
    speechEnd: number,
    asrFinal: number,
  ): void {
    this.history.push({ role: "user", content: answer });
    this.bargeInCandidate = null;

    const turn: AgentTurn = {
      idx: this.nextIdx++,
      callerText: answer,
      eotTrigger,
      text: "",
      timings: { ...EMPTY_TURN_TIMINGS, t_speech_end: speechEnd, t_asr_final: asrFinal },
      abort: new AbortController(),
      tts: null,
      llmDone: false,
      ttsDone: false,
      audioMsSent: 0,
      finishTimer: null,
    };
    this.current = turn;
    this.sm.to("thinking");

    turn.tts = this.o.providers.tts.start({
      onAudio: (pcm) => this.onTtsAudio(turn, pcm),
      onDone: () => {
        turn.ttsDone = true;
        this.maybeFinishTurn();
      },
      onError: (error) => this.turnFailed(turn, "tts", error),
    });
    void this.runLlm(turn);
  }

  private async runLlm(turn: AgentTurn): Promise<void> {
    const splitter = new SentenceSplitter();
    try {
      const stream = this.o.providers.llm.stream({
        system: this.o.systemPrompt ?? DEMO_SYSTEM_PROMPT,
        messages: [...this.history],
        signal: turn.abort.signal,
      });
      for await (const delta of stream) {
        if (turn.abort.signal.aborted) return;
        if (turn.timings.t_llm_first_token === null) turn.timings.t_llm_first_token = this.now();
        turn.text += delta;
        this.send({ type: "agent.text", turnIdx: turn.idx, delta });
        for (const sentence of splitter.push(delta)) turn.tts?.push(sentence);
      }
      if (turn.abort.signal.aborted) return;
      const rest = splitter.flush();
      if (rest) turn.tts?.push(rest);
      turn.llmDone = true;
      turn.tts?.finish();
    } catch (error) {
      if (turn.abort.signal.aborted) return;
      this.turnFailed(turn, "llm", error as Error);
    }
  }

  private onTtsAudio(turn: AgentTurn, pcm: Uint8Array): void {
    if (turn !== this.current || turn.abort.signal.aborted) return;
    if (turn.timings.t_tts_first_byte === null) turn.timings.t_tts_first_byte = this.now();
    const frameBytes = AGENT_FRAME_SAMPLES * BYTES_PER_SAMPLE;
    for (let off = 0; off < pcm.byteLength; off += frameBytes) {
      const frame = encodeAudioFrame(pcm.subarray(off, Math.min(off + frameBytes, pcm.byteLength)));
      if (!this.outbound.enqueue(frame)) {
        this.o.log.warn({ turnIdx: turn.idx }, "outbound audio queue full; dropping frame");
      }
    }
  }

  /** Called for every agent audio frame actually written to the socket. */
  private onFrameSent(frame: Uint8Array): void {
    const turn = this.current;
    if (!turn) return;
    if (turn.timings.t_playback_start === null) {
      // AGENTS.md section 3: playback start = first agent audio byte sent.
      turn.timings.t_playback_start = this.now();
      this.sm.to("speaking");
    }
    turn.audioMsSent += pcmDurationMs(frame.byteLength - 1);
  }

  /** Once LLM, TTS and the outbound queue are all done, wait out playback, then finish. */
  private maybeFinishTurn(): void {
    const turn = this.current;
    if (!turn?.llmDone || !turn.ttsDone || this.outbound.queued > 0) return;
    if (turn.finishTimer) return;
    const start = turn.timings.t_playback_start;
    if (start === null) {
      this.completeTurn(turn);
      return;
    }
    const playbackEnd = start + turn.audioMsSent + (this.o.playbackTailMs ?? 250);
    turn.finishTimer = setTimeout(
      () => this.completeTurn(turn),
      Math.max(0, playbackEnd - this.now()),
    );
  }

  private completeTurn(turn: AgentTurn): void {
    if (turn !== this.current) return;
    this.current = null;
    if (turn.text.trim()) this.history.push({ role: "assistant", content: turn.text.trim() });
    this.recordAgentTurn(turn, "completed", null, null, null);
    this.sm.to("listening");
    this.answerHeld();
  }

  /**
   * End the current agent turn early: abort the LLM, cancel TTS, drop queued
   * audio, record why, and move to the right state.
   *   barge_in        playback.stop, speaking -> interrupted -> listening
   *   superseded      thinking -> listening (a new turn starts right after)
   *   provider_error  -> listening (playback.stop if audio was playing)
   *   call_ended      the caller hung up; end() moves to ended
   */
  private stopTurn(
    turn: AgentTurn,
    reason: EndReason,
    bargeInStart: number | null = null,
    bargeInSource: BargeInSource | null = null,
  ): void {
    this.current = null;
    this.bargeInCandidate = null;
    if (turn.finishTimer) clearTimeout(turn.finishTimer);
    turn.abort.abort();
    turn.tts?.cancel();
    this.outbound.clear();

    const audible = turn.timings.t_playback_start !== null;
    let playbackStop: number | null = null;
    if (audible && (reason === "barge_in" || reason === "provider_error")) {
      this.send({ type: "playback.stop", turnIdx: turn.idx, reason: "barge_in" });
      playbackStop = this.now();
    }
    // The caller heard part of the reply, so it belongs in the history.
    if (audible && turn.text.trim()) {
      this.history.push({ role: "assistant", content: turn.text.trim() });
    }
    const isBargeIn = reason === "barge_in";
    this.recordAgentTurn(
      turn,
      reason,
      isBargeIn ? bargeInStart : null,
      isBargeIn ? playbackStop : null,
      isBargeIn ? bargeInSource : null,
    );

    if (reason === "barge_in") {
      this.sm.to("interrupted");
      this.sm.to("listening");
    } else if (reason === "superseded" || reason === "provider_error") {
      this.sm.to("listening");
    }
    this.o.log.info(
      {
        turnIdx: turn.idx,
        reason,
        bargeInMs:
          isBargeIn && bargeInStart !== null && playbackStop !== null
            ? playbackStop - bargeInStart
            : null,
      },
      "agent turn stopped",
    );
  }

  private turnFailed(turn: AgentTurn, stage: "llm" | "tts", error: Error): void {
    if (turn !== this.current) return;
    this.providerError(stage, error);
    this.stopTurn(turn, "provider_error");
    this.answerHeld();
  }

  private recordAgentTurn(
    turn: AgentTurn,
    endReason: EndReason,
    bargeInStart: number | null,
    playbackStop: number | null,
    bargeInSource: BargeInSource | null,
  ): void {
    const interrupted = endReason === "barge_in";
    const bargeInLatencyMs =
      bargeInStart !== null && playbackStop !== null ? playbackStop - bargeInStart : null;
    this.send({
      type: "turn.timings",
      turnIdx: turn.idx,
      interrupted,
      endReason,
      eotTrigger: turn.eotTrigger,
      timings: turn.timings,
      turnLatencyMs: turnLatencyMs(turn.timings),
      stages: waterfallStages(turn.timings),
      bargeInLatencyMs,
      bargeInSource,
      toolMs: null,
      fillerSpoken: false,
    });
    this.saveTurn({
      idx: turn.idx,
      role: "agent",
      text: turn.text.trim(),
      timings: turn.timings,
      interrupted,
      endReason,
      eotTrigger: turn.eotTrigger,
      bargeInSource,
      tBargeInStart: bargeInStart,
      tPlaybackStop: playbackStop,
    });
  }

  // ---- Plumbing -----------------------------------------------------------

  private saveTurn(turn: Omit<Parameters<TurnStore["saveTurn"]>[0], "callId" | "tenantId">) {
    if (!this.callId) return;
    void this.track(
      this.o.store
        .saveTurn({ ...turn, callId: this.callId, tenantId: this.o.tenantId })
        .catch((error: Error) =>
          this.o.log.warn({ err: error.message, idx: turn.idx }, "failed to save turn"),
        ),
    );
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => {});
    return promise;
  }

  /**
   * Map an ASR audio offset to the gateway time the frame containing it
   * arrived. A frame covers (start, end]; an onset exactly on a boundary
   * belongs to the frame that starts there, an end to the frame that ends there.
   */
  private audioTimeToClock(offsetMs: number, edge: "start" | "end"): number {
    for (const r of this.receipts) {
      if (edge === "start" ? r.endMs > offsetMs : r.endMs >= offsetMs) return r.receivedAt;
    }
    return this.now();
  }

  private providerError(stage: string, error: Error): void {
    this.o.log.warn({ stage, err: error.message }, "provider error");
    this.sendError("provider_error", `${stage} provider failed: ${error.message}`);
  }

  private sendError(code: ErrorCode, message: string): void {
    this.send({ type: "error", code, message });
  }

  private send(message: ServerMessage): void {
    if (this.o.transport.isOpen()) this.o.transport.send(serializeWsMessage(message));
  }
}
