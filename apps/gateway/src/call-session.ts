import {
  AGENT_FRAME_SAMPLES,
  AUDIO_CHANNELS,
  AUDIO_ENCODING,
  AUDIO_SAMPLE_RATE,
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
import type { AsrStream, LlmMessage, Providers, TtsStream } from "./providers/types";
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
  now?: () => number;
}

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
      onPartial: (text) => this.onPartial(text),
      onFinal: (text) => this.callerText.push(text),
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

  /** True once the current agent turn has sent audio: only then can the caller barge in. */
  private agentAudible(): boolean {
    return this.current !== null && this.current.timings.t_playback_start !== null;
  }

  private onSpeechStarted(audioOffsetMs: number | undefined): void {
    if (this.ended || !this.agentAudible()) return;
    const onset =
      audioOffsetMs === undefined ? this.now() : this.audioTimeToClock(audioOffsetMs, "start");
    this.bargeIn(onset);
  }

  private onPartial(text: string): void {
    if (this.ended) return;
    this.send({ type: "transcript.partial", text });
    // Fallback in case the ASR missed speech onset: real words over agent audio.
    // While thinking, partials never cancel the answer; only an end of turn does.
    if (text.trim() && this.agentAudible()) this.bargeIn(this.now());
  }

  private onEndOfTurn(speechEndAudioOffsetMs: number | undefined, trigger: EotTrigger): void {
    if (this.ended) return;
    const said = this.callerText.join(" ").trim();
    if (!said) return;
    this.callerText = [];

    let answer = said;
    const turn = this.current;
    if (turn) {
      if (this.agentAudible()) {
        // Speaking, and the ASR gave no onset or partial first: still a barge-in.
        this.bargeIn(this.now());
      } else {
        // Still thinking: the caller kept talking. Drop the pending answer and
        // answer once, to everything they said since the last agent reply.
        answer = `${turn.callerText} ${said}`;
        this.stopTurn(turn, "superseded");
        const last = this.history.at(-1);
        if (last?.role === "user" && last.content === turn.callerText) this.history.pop();
      }
    }

    const asrFinal = this.now();
    const speechEnd =
      speechEndAudioOffsetMs === undefined
        ? asrFinal
        : Math.min(asrFinal, this.audioTimeToClock(speechEndAudioOffsetMs, "end"));
    this.startAgentTurn(said, answer, trigger, speechEnd, asrFinal);
  }

  // ---- Agent turn ---------------------------------------------------------

  /**
   * `said` is this utterance (stored as the caller turn); `answer` is what the
   * agent replies to, which also includes words from a superseded turn.
   */
  private startAgentTurn(
    said: string,
    answer: string,
    eotTrigger: EotTrigger,
    speechEnd: number,
    asrFinal: number,
  ): void {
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
      tBargeInStart: null,
      tPlaybackStop: null,
    });
    this.history.push({ role: "user", content: answer });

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
    this.recordAgentTurn(turn, "completed", null, null);
    this.sm.to("listening");
  }

  /** Barge-in: caller speech while agent audio is playing. */
  private bargeIn(onset: number): void {
    const turn = this.current;
    if (!turn) return;
    this.stopTurn(turn, "barge_in", onset);
  }

  /**
   * End the current agent turn early: abort the LLM, cancel TTS, drop queued
   * audio, record why, and move to the right state.
   *   barge_in        playback.stop, speaking -> interrupted -> listening
   *   superseded      thinking -> listening (a new turn starts right after)
   *   provider_error  -> listening (playback.stop if audio was playing)
   *   call_ended      the caller hung up; end() moves to ended
   */
  private stopTurn(turn: AgentTurn, reason: EndReason, bargeInStart: number | null = null): void {
    this.current = null;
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
  }

  private recordAgentTurn(
    turn: AgentTurn,
    endReason: EndReason,
    bargeInStart: number | null,
    playbackStop: number | null,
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
    });
    this.saveTurn({
      idx: turn.idx,
      role: "agent",
      text: turn.text.trim(),
      timings: turn.timings,
      interrupted,
      endReason,
      eotTrigger: turn.eotTrigger,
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
