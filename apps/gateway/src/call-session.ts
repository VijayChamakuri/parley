import {
  AGENT_FRAME_SAMPLES,
  AUDIO_CHANNELS,
  AUDIO_ENCODING,
  AUDIO_SAMPLE_RATE,
  type AudioFormat,
  audioDurationMs,
  type BargeInSource,
  type BargeInStage,
  BYTES_PER_SAMPLE,
  EMPTY_LATENCY_DETAILS,
  EMPTY_TURN_TIMINGS,
  type EndReason,
  type EotReason,
  type EotTrigger,
  type ErrorCode,
  FAILURE_LINE,
  FAILURE_VOICEMAIL_LINE,
  isControlTool,
  type LlmTiming,
  MULAW_FRAME_BYTES,
  MULAW_SILENCE,
  NO_TRANSFER_LINE,
  PHONE_GREETING,
  PHONE_RECORDING_NOTICE,
  PHONE_TIMEOUT_GOODBYE,
  redactPii,
  type ServerMessage,
  TRANSFER_LINE,
  type TurnLatencyDetails,
  type TurnTimings,
  turnLatencyMs,
  VOICEMAIL_PROMPT,
  VOICEMAIL_UNAVAILABLE_PROMPT,
  waterfallStages,
} from "@parley/shared";
import type { FastifyBaseLogger } from "fastify";
import { DEFAULT_OUTBOUND, OutboundAudio, type OutboundOptions, type Transport } from "./outbound";
import {
  buildSystemContext,
  buildSystemPrompt,
  DEMO_SYSTEM_PROMPT,
  TOOL_FILLER_LINE,
} from "./prompt";
import { hasTrailingPhoneFragment, soundsIncomplete } from "./providers/end-of-turn";
import type { SmsProvider } from "./providers/sms/types";
import type {
  AsrEvents,
  AsrStream,
  LlmContentBlock,
  LlmEvent,
  LlmMessage,
  LlmRequest,
  LlmTimingEvent,
  Providers,
  TranscriptEvent,
  TtsStream,
} from "./providers/types";
import { SENTENCE_IDLE_MS, SentenceSplitter } from "./sentences";
import { StateMachine } from "./state-machine";
import { type CallTelemetry, NOOP_CALL_TELEMETRY } from "./telemetry/types";
import type { TelephonyControl } from "./telephony/control";
import type { BookingStore } from "./tools/booking-store";
import { offeredStarts } from "./tools/offers";
import {
  type BookingConfirmation,
  type CallerDetails,
  mentionsName,
  mentionsPhoneNumber,
  noteBookings,
  type RoundCall,
  templatedAnswer,
} from "./tools/templated-answers";
import { runTool, type ToolContext, toolDefinitions } from "./tools/toolbox";
import type {
  CallEnding,
  CallStatus,
  FailureStage,
  TurnStore,
  VoicemailReason,
} from "./turn-store";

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
  /**
   * Booking tools. Without them (or without hours and services for the
   * tenant) the agent has no tools and uses the plain demo prompt.
   */
  tools?: { bookings: BookingStore; sms: SmsProvider };
  /** Speak TOOL_FILLER_LINE if a tool round runs this long with no agent audio; 0 disables. */
  toolFillerMs?: number;
  /**
   * Answer unambiguous availability results and a confirmed booking with a
   * templated reply instead of another model round (ADR 0008,
   * TEMPLATED_AVAILABILITY). Default false: every reply comes from the model.
   */
  templatedAnswers?: boolean;
  /** Bench clock for tools and system context. Latency uses now(). */
  calendarNow?: (timeZone: string, now: number) => Date;
  phone?: {
    providerCallId: string;
    callerPhone: string | null;
    /** The tenant the dialled number belongs to (signed in the stream token, M5). */
    tenantId?: string;
    finalizeRecording(callId: string, tenantId: string): Promise<void>;
    simulation?: { mode: "fake" | "real"; scenario?: string; fixture?: "slot_taken" };
    /** Pinned calendar date sent by a local bench call (PARLEY_BENCH=true only). */
    calendarDate?: string;
    close(status: CallStatus): void;
  };
  prepareTenant?: () => Promise<void>;
  now?: () => number;
  // ---- M6 (ADR 0011) ----
  /** Start straight in voicemail after the disclosure (over capacity, draining). */
  voicemailOnly?: VoicemailReason;
  /** Longest voicemail (VOICEMAIL_MAX_SECONDS). Default 120 s. */
  voicemailMaxMs?: number;
  /** A model round with no event for this long fails (LLM_TIMEOUT_MS). Default 10 s. */
  llmTimeoutMs?: number;
  /** Live-call control for warm transfer (phone calls). */
  telephony?: TelephonyControl;
  /** Backoff before reconnecting a dropped ASR or TTS stream. Default 250 ms. */
  reconnectBackoffMs?: number;
  telemetry?: CallTelemetry;
  /** Called once when the call has fully ended (capacity and drain tracking). */
  onEnded?: () => void;
  // ---- Latency round 3 (ADR 0012). Each defaults to off: the M6 behavior. ----
  /** EARLY_TOOL_START: run each tool when its tool_use block is complete. */
  earlyToolStart?: boolean;
  /** SPECULATIVE_LLM: start the model request at a complete-sounding final. */
  speculativeLlm?: boolean;
  /** EARLY_CLAUSE: the first clause may also end at a semicolon, colon or dash. */
  earlyClause?: boolean;
  /** First-text window for detecting an availability tool before releasing text. */
  templateHoldMs?: number;
  /** FILLER_TIMING: no filler once the tool result is back; gap only while it plays. */
  fillerTiming?: boolean;
}

/** End-of-turn details carried onto the agent turn (ADR 0012). */
interface EotInfo {
  reason: EotReason;
  waitMs: number | null;
}

/**
 * A model request started before the end of turn (ADR 0012). Its events are
 * buffered: nothing is spoken, no tool runs and nothing enters history until
 * the turn adopts it at the end of turn.
 */
interface Speculation {
  /** The caller text it answers. */
  text: string;
  abort: AbortController;
  events: LlmEvent[];
  done: boolean;
  error: unknown;
  wake: (() => void) | null;
  timing: LlmTiming;
}

/** ASR reconnects per call before the call falls back to voicemail. */
export const MAX_ASR_RECONNECTS = 3;
/** A new drop this soon after a reconnect means the reconnect failed. */
export const ASR_HEALTHY_MS = 5000;
/** Caller audio kept for replay into a reconnected ASR stream. */
const ASR_REPLAY_MS = 10_000;

/** Tool rounds per agent turn; the round after the last must answer in words. */
export const MAX_TOOL_ROUNDS = 4;

/**
 * Silence played between the filler's audio and a templated answer's
 * (ADR 0008; queued as silence frames ahead of the answer since ADR 0009).
 */
export const FILLER_GAP_MS = 300;

/** Without a first-word offset, caller words must arrive this long after playback start. */
const NO_OFFSET_GRACE_MS = 300;

/**
 * Words whose first word starts up to this long before playback start still
 * count as an interruption (ADR 0009). ASR word starts are estimates and can
 * fall a little before the audible onset; a caller who starts talking just
 * as the agent does would otherwise be ignored until the ASR opens a new
 * segment. The caller's previous utterance starts well over a second before
 * playback, so it is still excluded.
 */
export const BARGE_IN_START_TOLERANCE_MS = 250;

/** Caller words held while the agent was speaking, answered once it finishes. */
interface HeldUtterance {
  text: string;
  eotTrigger: EotTrigger;
  speechEnd: number;
  asrFinal: number;
  eotAt: number;
  eot?: EotInfo;
}

type Qualification =
  | { ok: true; words: number }
  | { ok: false; reason: "too_few_words" | "before_playback"; words: number };

interface AgentTurn {
  idx: number;
  /** Everything the caller said since the last agent reply; what this turn answers. */
  callerText: string;
  eotTrigger: EotTrigger | null;
  /**
   * A fixed line instead of a model reply. "line" is any other fixed text
   * (voicemail prompts, transfer and failure lines; M6).
   */
  fixed: "notice" | "greeting" | "goodbye" | "line" | null;
  /** Text of a "line" turn. */
  lineText: string | null;
  /** Runs once the turn has fully played (M6: voicemail, transfer). */
  afterPlayback: (() => void) | null;
  /** Everything pushed to TTS, in order, so a retried stream can start over (M6). */
  pushedText: string[];
  /** TTS already failed once for this turn and was retried. */
  ttsRetried: boolean;
  /** A speculative request adopted as this turn's first round (ADR 0012). */
  prefetch: Speculation | null;
  /**
   * Tools started before the current round's message stop (ADR 0012), the
   * assistant message as far as it is complete, and whether the round's
   * message reached history. Paired synchronously if the round is cut off.
   */
  earlyTools: ToolRunner | null;
  earlyPartial: LlmMessage | null;
  roundInHistory: boolean;
  playbackMark: string | null;
  remainder: Buffer;
  text: string;
  timings: TurnTimings;
  latencyDetails: TurnLatencyDetails;
  activeToolStartedAt: number | null;
  abort: AbortController;
  tts: TtsStream | null;
  llmDone: boolean;
  ttsDone: boolean;
  audioMsSent: number;
  finishTimer: NodeJS.Timeout | null;
  /** Index of this turn's user message in history, once pushed. */
  userMessageIndex: number | null;
  /** Text of the LLM round still streaming (not yet in history). */
  roundText: string;
  roundOpen: boolean;
  /** A sentence of the reply has gone to TTS (so no filler is needed). */
  replySpoken: boolean;
  fillerTimer: NodeJS.Timeout | null;
  fillerSpoken: boolean;
  /** When the filler line went to TTS. */
  fillerAt: number | null;
  /** Audio frames queued for this turn, and their duration. */
  framesEnqueued: number;
  audioMsEnqueued: number;
  /**
   * When each queued frame starts playing, by frame index: frames go out
   * faster than real time, so a frame plays at the later of when it was
   * sent and when the previous frame ends.
   */
  framePlayAt: number[];
  /** When the audio sent so far ends playing. */
  playEnd: number;
  /** When the last TTS audio arrived. */
  lastAudioAt: number | null;
  /**
   * The turn's TTS streams, played strictly in order (ADR 0009). The answer
   * gets its own stream so its first audio frame is known exactly; a later
   * stream's audio is buffered until the earlier ones are done.
   */
  ttsSegments: TtsSegment[];
  /** The segment whose audio is playing now. */
  activeSegment: number;
  /** The segment that holds the answer. */
  answerSegment: number | null;
  /** The current LLM round has released text to TTS. */
  roundSpoke: boolean;
  /** check_availability results of this turn, for offered_starts. */
  availabilityResults: string[];
  /** Caller words rejected as starting before playback, logged with a barge-in. */
  earlyWordRejects: number;
  tToolStart: number | null;
  tToolEnd: number | null;
}

/** One TTS stream of a turn and the audio it produced before its turn to play. */
interface TtsSegment {
  stream: TtsStream;
  done: boolean;
  /** Text was pushed to it. */
  pushed: boolean;
  buffer: Uint8Array[];
  /** Index of the turn's first frame from this segment, once it plays. */
  startFrame: number | null;
  /** Silence queued before this segment's first frame. */
  leadSilenceMs: number;
}

/** Per-frame receipt times, to map ASR audio offsets onto the gateway clock. */
interface FrameReceipt {
  endMs: number;
  receivedAt: number;
}
const MAX_RECEIPTS = 1500; // 30 s of 20 ms frames

export class CallSession {
  readonly sm: StateMachine;
  readonly format: AudioFormat;
  callId: string | null = null;
  /**
   * When the disclosure's first audio frame was sent (phone calls). Until
   * then no caller audio reaches ASR or the recording (M5, docs/consent.md).
   */
  disclosureStartedAt: number | null = null;

  private readonly outbound: OutboundAudio;
  /** The tenant's disclosure (tenants.disclosure_text), played before the greeting. */
  private disclosureText = PHONE_RECORDING_NOTICE;
  private readonly now: () => number;
  private readonly history: LlmMessage[] = [];
  private asr: AsrStream | null = null;
  private current: AgentTurn | null = null;
  private callerText: string[] = [];
  private callerTurnIdx: number | undefined;
  private pendingPhoneCaller: { idx: number; text: string; trigger: EotTrigger } | null = null;
  private callerAsrFinal: number | null = null;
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
  private callCreation: Promise<boolean> | null = null;
  private ending: Promise<void> | null = null;
  private toolCtx: ToolContext | null = null;
  private systemPrompt: string;
  /**
   * Tool results still being produced by an interrupted turn. They are added
   * to history before the next user message, so every tool call has a result.
   */
  private toolWork: Promise<void> = Promise.resolve();
  /** Bookings this call made, by id, for a templated confirmation. */
  private readonly bookingsMade = new Map<string, BookingConfirmation>();
  private started = false;
  /** The speculative model request waiting for the end of turn (ADR 0012). */
  private speculation: Speculation | null = null;
  private discardedRequests: LlmTiming[] = [];
  /** Tool results from an interrupted turn still pending: no speculation until they land. */
  private toolWorkPending = false;
  private readonly telemetry: CallTelemetry;
  /** How the call ended when the session decided it (voicemail, transfer). */
  private callEnding: CallEnding = {};
  /** Set while the caller leaves a voicemail (M6). */
  private voicemail: {
    reason: VoicemailReason;
    parts: string[];
    timer: NodeJS.Timeout | null;
  } | null = null;
  // ASR reconnect (M6): audio since the last final, replayed into a new stream.
  private asrReplay: { pcm: Uint8Array; ms: number }[] = [];
  private asrReplayMs = 0;
  private asrReconnects = 0;
  private lastAsrReconnectAt = 0;
  /** Offset of the current ASR stream's audio within the whole call's audio. */
  private asrOffsetBaseMs = 0;

  constructor(private readonly o: CallSessionOptions) {
    this.now = o.now ?? Date.now;
    this.telemetry = o.telemetry ?? NOOP_CALL_TELEMETRY;
    this.format = o.phone ? "mulaw8k" : "pcm16k";
    this.systemPrompt = o.systemPrompt ?? DEMO_SYSTEM_PROMPT;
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

  /** Create or claim the call row, open ASR and tell the client we are ready. */
  async start(): Promise<boolean> {
    const { providers, phone, store } = this.o;
    const call = {
      tenantId: this.o.tenantId,
      providers: {
        mode: providers.mode,
        asr: providers.asr.name,
        llm: providers.llm.name,
        llmModel: providers.llm.model,
        tts: providers.tts.name,
        ttsModel: providers.tts.model ?? null,
      },
    };
    this.callCreation = phone
      ? Promise.resolve(this.o.prepareTenant?.())
          .then(() =>
            store.claimPhoneCall({
              ...call,
              providerCallId: phone.providerCallId,
              callerPhone: phone.callerPhone,
              channel: phone.simulation ? "sim" : "phone",
            }),
          )
          .then(({ id, claimed }) => {
            if (claimed) this.callId = id;
            return claimed;
          })
      : store.createCall({ ...call, channel: "browser" }).then((id) => {
          this.callId = id;
          return true;
        });
    if (!(await this.callCreation) || this.ended || !this.callId) return false;
    providers.tts.warmUp?.(this.format);
    if (this.o.tools) {
      const tenant = await this.o.tools.bookings
        .getTenant(this.o.tenantId)
        .catch((error: Error) => {
          this.o.log.warn(
            { err: error.message },
            "could not load tenant; continuing without tools",
          );
          return null;
        });
      if (tenant) this.disclosureText = tenant.disclosureText;
      if (tenant?.config) {
        this.toolCtx = {
          tenant: { ...tenant, config: tenant.config },
          callId: this.callId,
          bookings: this.o.tools.bookings,
          sms: this.o.tools.sms,
          now: () => {
            const now = this.now();
            return this.o.calendarNow?.(tenant.timeZone, now) ?? new Date(now);
          },
        };
        this.systemPrompt =
          this.o.systemPrompt ?? buildSystemPrompt(this.toolCtx.tenant, { phone: !!phone });
      }
    }
    if (this.ended) return false;
    this.startAsr();
    this.started = true;
    this.telemetry.callStarted(this.callId);
    this.send({
      type: "session.ready",
      callId: this.callId,
      audio: { encoding: AUDIO_ENCODING, sampleRate: AUDIO_SAMPLE_RATE, channels: AUDIO_CHANNELS },
    });
    this.send({ type: "state", state: this.sm.state });
    this.o.log.info(
      { callId: this.callId, providers: providers.mode, voicemailOnly: this.o.voicemailOnly },
      "call started",
    );
    if (phone) this.startAgentTurn("", null, null, null, "notice");
    return true;
  }

  /**
   * Open an ASR stream. Its audio offsets count from its first byte, so they
   * are shifted by the base of the audio it starts with (0, or the replayed
   * audio after a reconnect) to stay on the call's audio timeline.
   */
  private startAsr(): void {
    const base = this.asrOffsetBaseMs;
    const shift = (ms: number | undefined) => (ms === undefined ? undefined : ms + base);
    let stream: AsrStream | null = null;
    const events: AsrEvents = {
      onSpeechStarted: (e) => this.onSpeechStarted(shift(e.audioOffsetMs)),
      onPartial: (e) =>
        this.onPartial({ text: e.text, audioStartOffsetMs: shift(e.audioStartOffsetMs) }),
      onFinal: (e) =>
        this.onFinal({ text: e.text, audioStartOffsetMs: shift(e.audioStartOffsetMs) }),
      onEndOfTurn: (e) =>
        this.onEndOfTurn(
          shift(e.speechEndAudioOffsetMs),
          e.trigger,
          e.reason ? { reason: e.reason, waitMs: e.waitMs ?? null } : undefined,
        ),
      onError: (error) => this.onAsrError(stream, error),
    };
    stream = this.o.providers.asr.start(events, this.format);
    this.asr = stream;
  }

  /**
   * The ASR stream failed (M6): reconnect once with backoff and replay the
   * caller audio since the last final, so words in flight are not lost. A
   * drop soon after a reconnect, or too many drops, means the reconnect
   * failed: say the fallback line and offer voicemail.
   */
  private onAsrError(stream: AsrStream | null, error: Error): void {
    if (this.ended || stream === null || stream !== this.asr) return;
    this.asr = null;
    void stream.close().catch(() => {});
    this.providerError("asr", error);
    this.noteFailure("asr");
    const now = this.now();
    const recentReconnect =
      this.lastAsrReconnectAt > 0 && now - this.lastAsrReconnectAt < ASR_HEALTHY_MS;
    if (this.asrReconnects >= MAX_ASR_RECONNECTS || recentReconnect) {
      this.o.log.warn({ callId: this.callId, stage: "asr" }, "asr reconnect failed");
      this.fallback("asr");
      return;
    }
    const backoff = (this.o.reconnectBackoffMs ?? 250) * 2 ** this.asrReconnects;
    setTimeout(() => {
      if (this.ended) return;
      this.asrReconnects += 1;
      this.lastAsrReconnectAt = this.now();
      this.asrOffsetBaseMs = this.audioMs - this.asrReplayMs;
      try {
        this.startAsr();
      } catch (e) {
        // The reconnect itself failed: no stream to retry on, so fall back now
        // (this.asr is null here, so onAsrError would return early).
        this.asr = null;
        this.providerError("asr", e as Error);
        this.noteFailure("asr");
        this.o.log.warn({ callId: this.callId, stage: "asr" }, "asr reconnect failed");
        this.fallback("asr");
        return;
      }
      this.o.log.info(
        { callId: this.callId, stage: "asr", replayMs: this.asrReplayMs },
        "asr reconnected",
      );
      for (const { pcm } of this.asrReplay) this.asr?.write(pcm);
    }, backoff);
  }

  /** Caller audio, already validated. */
  handleAudio(pcm: Uint8Array, receivedAt = this.now()): void {
    if (!this.started || this.ended || this.current?.fixed === "goodbye") return;
    // Consent: on a phone call nothing the caller says is transcribed before
    // the disclosure starts playing.
    if (this.o.phone && this.disclosureStartedAt === null) return;
    const ms = audioDurationMs(this.format, pcm.byteLength);
    this.audioMs += ms;
    this.receipts.push({ endMs: this.audioMs, receivedAt });
    if (this.receipts.length > MAX_RECEIPTS) this.receipts.shift();
    // Keep recent audio for a reconnected ASR stream (M6).
    this.asrReplay.push({ pcm: Uint8Array.from(pcm), ms });
    this.asrReplayMs += ms;
    while (this.asrReplayMs > ASR_REPLAY_MS && this.asrReplay.length > 1) {
      this.asrReplayMs -= this.asrReplay.shift()?.ms ?? 0;
    }
    this.asr?.write(pcm);
  }

  /** Words are final: audio before this point need not be replayed. */
  private clearAsrReplay(): void {
    this.asrReplay = [];
    this.asrReplayMs = 0;
  }

  onClientPlaybackStarted(turnIdx: number): void {
    this.o.log.debug({ turnIdx }, "client reported playback started");
  }

  /** Wait for the matching mark. Twilio also echoes cleared marks, which are stale. */
  onPlaybackMark(name: string): void {
    const turn = this.current;
    if (!turn || turn.playbackMark !== name) return;
    turn.playbackMark = null;
    if (turn.fixed === "notice") {
      // The mark comes back once the caller has heard the whole disclosure.
      if (this.callId) {
        const callId = this.callId;
        void this.track(
          this.o.store.markDisclosed(callId, this.o.tenantId, new Date(this.now())),
        ).catch((error: Error) =>
          this.o.log.warn({ err: error.message, callId }, "failed to record disclosure"),
        );
      }
      if (this.o.voicemailOnly) {
        // Over capacity or draining (M6): the disclosure, then voicemail.
        const reason = this.o.voicemailOnly;
        turn.fixed = "line";
        turn.afterPlayback = () => this.enterVoicemail(reason);
        this.speakFixed(turn, VOICEMAIL_UNAVAILABLE_PROMPT);
        return;
      }
      turn.fixed = "greeting";
      this.speakFixed(turn, PHONE_GREETING);
    } else {
      this.completeTurn(turn);
    }
  }

  sayGoodbye(): void {
    if (this.ended || !this.started || this.current?.fixed === "goodbye") return;
    if (this.voicemail?.timer) clearTimeout(this.voicemail.timer);
    if (this.current) {
      this.stopTurn(this.current, "call_ended", null, null, true);
      if (this.sm.state !== "listening") this.sm.to("listening");
    }
    this.held = [];
    this.startAgentTurn("", null, null, null, "goodbye");
  }

  /** End the call. Concurrent callers await the same cleanup. */
  end(status: CallStatus = "completed"): Promise<void> {
    this.ending ??= this.finishCall(status);
    return this.ending;
  }

  private async finishCall(status: CallStatus): Promise<void> {
    this.ended = true;
    this.discardSpeculation();
    if (this.voicemail?.timer) clearTimeout(this.voicemail.timer);
    if (this.current) this.stopTurn(this.current, "call_ended");
    this.outbound.clear();
    if (this.sm.state !== "ended") this.sm.to("ended");
    // Closing ASR flushes its last finals; a voicemail still collects them.
    await Promise.allSettled([this.asr?.close(), this.o.providers.tts.close()]);
    await this.callCreation?.catch(() => {});
    try {
      if (this.voicemail && this.callId) this.saveVoicemailTurn();
      if (this.callerTurnIdx !== undefined && this.callerText.length > 0) {
        this.recordCallerTurn(this.callerText.join(" ").trim(), null, this.callerTurnIdx);
      }
      await this.idle();
      if (!this.callId) return;
      try {
        await this.o.phone?.finalizeRecording(this.callId, this.o.tenantId);
      } catch {
        status = "failed";
        this.o.log.warn({ callId: this.callId }, "failed to save recording");
      }
      await this.o.store.endCall(this.callId, this.o.tenantId, status, {
        ...this.callEnding,
        ...(this.discardedRequests.length ? { discardedLlmTiming: this.discardedRequests } : {}),
      });
      this.o.log.info(
        { callId: this.callId, status, outcome: this.callEnding.outcome },
        "call ended",
      );
    } finally {
      this.telemetry.callEnded(status);
      this.o.onEnded?.();
    }
  }

  /** Wait for pending persistence writes and tool work. */
  async idle(): Promise<void> {
    await this.toolWork;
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
    if (this.speculation) this.discardSpeculation();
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
    if (this.ended || this.voicemail) return;
    this.send({ type: "transcript.partial", text });
    // New words after a speculative request: the caller is still talking.
    if (text.trim() && this.speculation) this.discardSpeculation();
    if (!text.trim() || !this.agentAudible()) return;
    this.tryBargeIn("partial", text, audioStartOffsetMs);
  }

  private onFinal({ text, audioStartOffsetMs }: TranscriptEvent): void {
    // A voicemail keeps every final, including the ones flushed at hang-up.
    if (this.voicemail) {
      if (text.trim()) this.voicemail.parts.push(text.trim());
      this.clearAsrReplay();
      return;
    }
    if (this.ended || !text.trim()) return;
    this.clearAsrReplay();
    if (this.callerText.length === 0) this.callerStartOffsetMs = audioStartOffsetMs;
    const turn = this.current;
    const fragment = this.pendingPhoneCaller;
    if (turn && fragment && !this.agentAudible()) {
      this.pendingPhoneCaller = null;
      this.callerTurnIdx = fragment.idx;
      this.stopTurn(turn, "superseded");
      if (
        turn.userMessageIndex === this.history.length - 1 &&
        this.history.at(-1)?.content === turn.callerText
      ) {
        this.history.pop();
      }
      this.callerText.unshift(fragment.text.replace(/\.(?=\s*$)/, ""));
    }
    this.callerText.push(text);
    this.callerAsrFinal = this.now();
    if (this.agentAudible()) this.tryBargeIn("final", text, audioStartOffsetMs);
    else this.maybeSpeculate();
  }

  private onEndOfTurn(
    speechEndAudioOffsetMs: number | undefined,
    trigger: EotTrigger,
    eot?: EotInfo,
  ): void {
    if (this.ended || this.voicemail) {
      this.discardSpeculation();
      return;
    }
    this.clearAsrReplay();
    const said = this.callerText.join(" ").trim();
    const eotAt = this.now();
    const asrFinal = this.callerAsrFinal ?? eotAt;
    const startOffset = this.callerStartOffsetMs;
    this.callerAsrFinal = null;
    this.callerText = [];
    const callerIdx = this.callerTurnIdx;
    this.callerTurnIdx = undefined;
    this.callerStartOffsetMs = undefined;
    if (!said) return;

    const speechEnd =
      speechEndAudioOffsetMs === undefined
        ? asrFinal
        : Math.min(asrFinal, this.audioTimeToClock(speechEndAudioOffsetMs, "end"));

    const turn = this.current;
    if (turn && (this.agentAudible() || turn.fixed)) {
      if (!this.tryBargeIn("end_of_turn", said, startOffset)) {
        // Not a confirmed interruption: let the agent finish, then answer.
        this.recordCallerTurn(said, trigger);
        this.held.push({ text: said, eotTrigger: trigger, speechEnd, asrFinal, eotAt, eot });
        this.discardSpeculation();
        return;
      }
    } else if (turn) {
      // Still thinking: the caller kept talking. Drop the pending answer and
      // answer once, to everything they said since the last agent reply.
      // If the dropped turn already ran tool rounds, its words stay in the
      // history (with those rounds) and only the new words are answered.
      this.stopTurn(turn, "superseded");
      const last = this.history.at(-1);
      const ownMessageIsLast =
        turn.userMessageIndex === this.history.length - 1 && last?.content === turn.callerText;
      if (turn.userMessageIndex === null || ownMessageIsLast) {
        if (ownMessageIsLast) this.history.pop();
        this.held.unshift({
          text: turn.callerText,
          eotTrigger: turn.eotTrigger ?? trigger,
          speechEnd,
          asrFinal,
          eotAt,
        });
      }
    }

    if (eot?.reason === "continuation" && hasTrailingPhoneFragment(said)) {
      // Commit an incomplete caller row only once its reply becomes audible
      // or ends. A late final can still complete the same caller turn.
      this.pendingPhoneCaller = { idx: callerIdx ?? this.nextIdx++, text: said, trigger };
    } else {
      this.recordCallerTurn(said, trigger, callerIdx);
    }
    const answer = [...this.held.map((h) => h.text), said].join(" ");
    this.held = [];
    // A speculative request for exactly these words becomes this turn's first round.
    const prefetch = this.takeSpeculation(answer);
    this.startAgentTurn(answer, trigger, speechEnd, asrFinal, null, eotAt, null, eot, prefetch);
  }

  /** Check caller words against the barge-in rules; interrupt if they qualify. */
  private tryBargeIn(
    source: BargeInSource,
    text: string,
    audioStartOffsetMs: number | undefined,
  ): boolean {
    const turn = this.current;
    if (!turn || turn.fixed === "notice" || turn.fixed === "goodbye" || turn.fixed === "line")
      return false;
    const q = this.qualify(text, audioStartOffsetMs);
    if (!q.ok) {
      if (q.reason === "before_playback") turn.earlyWordRejects += 1;
      this.o.log.debug({ source, reason: q.reason, words: q.words }, "barge-in candidate ignored");
      return false;
    }
    const firstWordAt =
      audioStartOffsetMs === undefined
        ? this.now()
        : this.audioTimeToClock(audioStartOffsetMs, "start");
    // Use the SpeechStarted onset only if it is shortly before the words;
    // an older one was a breath or noise earlier in the agent turn.
    const candidate = this.bargeInCandidate;
    const onset =
      candidate !== null &&
      candidate <= firstWordAt &&
      firstWordAt - candidate <= this.onsetWindowMs()
        ? candidate
        : firstWordAt;
    this.o.log.info(
      { turnIdx: turn.idx, source, words: q.words, earlyWordRejects: turn.earlyWordRejects },
      "barge-in",
    );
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
        : this.audioTimeToClock(audioStartOffsetMs, "start") >=
          playbackStart - BARGE_IN_START_TOLERANCE_MS;
    return startedAfterPlayback
      ? { ok: true, words }
      : { ok: false, reason: "before_playback", words };
  }

  // ---- Agent turn ---------------------------------------------------------

  private recordCallerTurn(
    said: string,
    eotTrigger: EotTrigger | null,
    callerIdx = this.nextIdx++,
  ): void {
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
      tToolStart: null,
      tToolEnd: null,
      fillerSpoken: false,
      tBargeInStart: null,
      tPlaybackStop: null,
    });
  }

  private commitPhoneFragment(): void {
    const pending = this.pendingPhoneCaller;
    if (!pending) return;
    this.pendingPhoneCaller = null;
    this.recordCallerTurn(pending.text, pending.trigger, pending.idx);
  }

  /** Answer caller words that were held while the agent was speaking. */
  private answerHeld(): void {
    const last = this.held.at(-1);
    if (this.ended || this.current || !last) return;
    const answer = this.held.map((h) => h.text).join(" ");
    this.held = [];
    // Timestamps are the caller's real ones, so this turn's latency includes
    // the time spent waiting for the previous agent turn to finish.
    this.startAgentTurn(
      answer,
      last.eotTrigger,
      last.speechEnd,
      last.asrFinal,
      null,
      last.eotAt,
      null,
      last.eot,
    );
  }

  /** `answer` is everything the agent replies to (caller rows are stored separately). */
  private startAgentTurn(
    answer: string,
    eotTrigger: EotTrigger | null,
    speechEnd: number | null,
    asrFinal: number | null,
    fixed: AgentTurn["fixed"] = null,
    eotAt: number | null = null,
    line: { text: string; then: (() => void) | null } | null = null,
    eot?: EotInfo,
    prefetch: Speculation | null = null,
  ): void {
    this.bargeInCandidate = null;

    const turn: AgentTurn = {
      idx: this.nextIdx++,
      callerText: answer,
      eotTrigger,
      fixed,
      lineText: line?.text ?? null,
      afterPlayback: line?.then ?? null,
      pushedText: [],
      ttsRetried: false,
      prefetch,
      earlyTools: null,
      earlyPartial: null,
      roundInHistory: true,
      playbackMark: null,
      remainder: Buffer.alloc(0),
      text: "",
      timings: { ...EMPTY_TURN_TIMINGS, t_speech_end: speechEnd, t_asr_final: asrFinal },
      latencyDetails: { ...EMPTY_LATENCY_DETAILS, t_end_of_turn: eotAt },
      activeToolStartedAt: null,
      abort: new AbortController(),
      tts: null,
      llmDone: false,
      ttsDone: false,
      audioMsSent: 0,
      finishTimer: null,
      userMessageIndex: null,
      roundText: "",
      roundOpen: false,
      replySpoken: false,
      fillerTimer: null,
      fillerSpoken: false,
      fillerAt: null,
      framesEnqueued: 0,
      audioMsEnqueued: 0,
      framePlayAt: [],
      playEnd: 0,
      lastAudioAt: null,
      ttsSegments: [],
      activeSegment: 0,
      answerSegment: null,
      roundSpoke: false,
      availabilityResults: [],
      earlyWordRejects: 0,
      tToolStart: null,
      tToolEnd: null,
    };
    this.current = turn;
    this.sm.to("thinking");
    if (eot) {
      turn.latencyDetails.eot_trigger = eot.reason;
      turn.latencyDetails.eot_wait_ms = eot.waitMs;
    }
    if (!fixed) {
      // ADR 0012: whether a speculative request served this turn, and how
      // many were thrown away since the previous agent turn.
      if (!this.o.speculativeLlm) turn.latencyDetails.speculative = "off";
      else if (prefetch) turn.latencyDetails.speculative = "used";
      else if (this.discardedRequests.length > 0) turn.latencyDetails.speculative = "discarded";
      else turn.latencyDetails.speculative = "off";
      if (this.o.speculativeLlm) {
        turn.latencyDetails.speculative_discarded = this.discardedRequests.length;
        turn.latencyDetails.llm_timing = this.discardedRequests;
        this.discardedRequests = [];
      }
    }

    if (fixed) {
      const text =
        fixed === "notice"
          ? this.disclosureText
          : fixed === "line"
            ? (turn.lineText ?? "")
            : PHONE_TIMEOUT_GOODBYE;
      this.speakFixed(turn, text);
    } else {
      turn.tts = this.openTts(turn);
      void this.runLlm(turn);
    }
  }

  /** Open a TTS stream as the turn's next segment; it plays after the earlier ones. */
  private openTts(turn: AgentTurn): TtsStream {
    const segment: Omit<TtsSegment, "stream"> & { stream?: TtsStream } = {
      done: false,
      pushed: false,
      buffer: [],
      startFrame: null,
      leadSilenceMs: 0,
    };
    const stream = this.o.providers.tts.start(
      {
        onAudio: (pcm) => {
          if (turn !== this.current) return;
          if (turn.answerSegment !== null && turn.ttsSegments[turn.answerSegment] === segment) {
            turn.latencyDetails.t_answer_tts_byte ??= this.now();
          }
          if (turn.ttsSegments[turn.activeSegment] === segment) {
            this.playSegmentAudio(turn, segment, pcm);
          } else segment.buffer.push(Uint8Array.from(pcm));
        },
        onDone: () => {
          if (turn !== this.current) return;
          segment.done = true;
          this.advanceTts(turn);
        },
        onError: (error) => this.turnFailed(turn, "tts", error),
      },
      this.format,
    );
    segment.stream = stream;
    turn.ttsDone = false;
    turn.ttsSegments.push(segment as TtsSegment);
    this.advanceTts(turn);
    return stream;
  }

  /**
   * Move playback to the next segment once the current one is done, playing
   * what it buffered; when the last segment is done, the turn's TTS is done.
   */
  private advanceTts(turn: AgentTurn): void {
    const last = turn.ttsSegments.length - 1;
    let segment = turn.ttsSegments[turn.activeSegment];
    if (segment && segment.startFrame === null) segment.startFrame = turn.framesEnqueued;
    while (segment?.done && turn.activeSegment < last) {
      turn.activeSegment += 1;
      segment = turn.ttsSegments[turn.activeSegment];
      if (!segment) break;
      if (!this.o.fillerTiming && segment.leadSilenceMs > 0) {
        this.enqueueSilence(turn, segment.leadSilenceMs);
        segment.leadSilenceMs = 0;
      }
      segment.startFrame = turn.framesEnqueued;
      const buffered = segment.buffer;
      segment.buffer = [];
      for (const pcm of buffered) this.playSegmentAudio(turn, segment, pcm);
    }
    if (!segment?.done || turn.activeSegment < last) return;
    this.flushRemainder(turn);
    turn.ttsDone = true;
    this.maybeFinishTurn();
  }

  private playSegmentAudio(
    turn: AgentTurn,
    segment: Omit<TtsSegment, "stream">,
    pcm: Uint8Array,
  ): void {
    if (this.o.fillerTiming && segment.leadSilenceMs > 0) {
      // Apply the gap when the answer is ready, using the queued and audible
      // filler rather than the time at which its synthesis completed.
      if (turn.playEnd > this.now() || this.outbound.queued > 0 || turn.remainder.length > 0) {
        this.enqueueSilence(turn, segment.leadSilenceMs);
      }
      segment.leadSilenceMs = 0;
      segment.startFrame = turn.framesEnqueued;
    }
    this.onTtsAudio(turn, pcm);
  }

  /** Send a partial mu-law frame left over from TTS, padded with silence. */
  private flushRemainder(turn: AgentTurn): void {
    if (!turn.remainder.length) return;
    const frame = Buffer.alloc(MULAW_FRAME_BYTES, MULAW_SILENCE);
    turn.remainder.copy(frame);
    turn.remainder = Buffer.alloc(0);
    this.enqueueAudio(turn, frame);
  }

  /** Queue at least `ms` of silence frames after the audio queued so far. */
  private enqueueSilence(turn: AgentTurn, ms: number): void {
    this.flushRemainder(turn);
    const frame =
      this.format === "mulaw8k"
        ? Buffer.alloc(MULAW_FRAME_BYTES, MULAW_SILENCE)
        : Buffer.alloc(AGENT_FRAME_SAMPLES * BYTES_PER_SAMPLE);
    const frameMs = audioDurationMs(this.format, frame.byteLength);
    for (let queued = 0; queued < ms; queued += frameMs) this.enqueueAudio(turn, frame);
  }

  /**
   * The answer starts here (ADR 0009): if the current TTS stream already has
   * text (a "let me check" line or the filler), finish it and give the answer
   * a stream of its own, so its first frame marks the answer's audio.
   * `leadSilenceMs` of silence plays between the earlier text and the answer.
   */
  private startAnswerSegment(turn: AgentTurn, leadSilenceMs = 0): void {
    const current = turn.ttsSegments.at(-1);
    if (current?.pushed) {
      turn.tts = this.openTts(turn);
      const answer = turn.ttsSegments.at(-1);
      if (answer) answer.leadSilenceMs = leadSilenceMs;
      current.stream.finish();
    }
    turn.answerSegment = turn.ttsSegments.length - 1;
    turn.latencyDetails.t_answer_tts_release = null;
    turn.latencyDetails.t_answer_tts_byte = null;
  }

  private speakFixed(turn: AgentTurn, text: string): void {
    turn.text = turn.text ? `${turn.text} ${text}` : text;
    turn.ttsDone = false;
    turn.llmDone = true;
    try {
      turn.tts = this.openTts(turn);
      this.speak(turn, text);
      turn.tts.finish();
    } catch (error) {
      this.turnFailed(turn, "tts", error as Error);
    }
  }

  /** Add a user message, merging into a trailing user message of tool results. */
  private pushUser(content: string | LlmContentBlock[]): number {
    const next = withUserMessage(this.history, content);
    this.history.length = 0;
    this.history.push(...next);
    return this.history.length - 1;
  }

  /**
   * The LLM side of a turn: up to MAX_TOOL_ROUNDS rounds of tool use, then a
   * spoken answer. Text from every round goes to TTS sentence by sentence.
   */
  private async runLlm(turn: AgentTurn): Promise<void> {
    const splitter = new SentenceSplitter({ clauseBreaks: this.o.earlyClause === true });
    const signal = turn.abort.signal;
    let sentenceIdle: NodeJS.Timeout | undefined;
    let roundTimer: NodeJS.Timeout | undefined;
    let templateTimer: NodeJS.Timeout | undefined;
    const cancelIdle = () => clearTimeout(sentenceIdle);
    const cancelTextTimers = () => {
      cancelIdle();
      clearTimeout(templateTimer);
    };
    signal.addEventListener("abort", cancelTextTimers, { once: true });
    try {
      // Results from an interrupted turn's tools must precede the new words.
      await this.toolWork;
      if (signal.aborted) return;
      turn.userMessageIndex = this.pushUser(turn.callerText);
      turn.latencyDetails.answer_path = "model";
      const context = this.requestContext();

      for (let round = 0; ; round++) {
        const calls: { id: string; name: string; input: unknown }[] = [];
        let end: { stopReason: string; message: LlmMessage } | null = null;
        turn.roundText = "";
        turn.roundOpen = true;
        turn.roundSpoke = false;
        turn.earlyTools = null;
        turn.earlyPartial = null;
        turn.roundInHistory = false;
        const holdMs = this.o.templateHoldMs ?? 0;
        let textMode: "probing" | "availability" | "streaming" =
          this.o.templatedAnswers && context && round < MAX_TOOL_ROUNDS && holdMs > 0
            ? "probing"
            : "streaming";
        let holdDeadline: number | undefined;
        const publishText = (text: string, startsRound: boolean) => {
          if (signal.aborted) return;
          cancelIdle();
          const delta =
            startsRound && /\S$/.test(turn.text) && /^\S/.test(text) ? ` ${text}` : text;
          turn.text += delta;
          this.send({ type: "agent.text", turnIdx: turn.idx, delta });
          for (const sentence of splitter.push(delta)) this.speak(turn, sentence);
          if (splitter.hasIdleBoundary) {
            sentenceIdle = setTimeout(() => {
              const sentence = splitter.flush();
              if (sentence) this.speak(turn, sentence);
            }, SENTENCE_IDLE_MS);
          }
        };
        const releaseHeldText = () => {
          if (textMode === "streaming") return;
          textMode = "streaming";
          clearTimeout(templateTimer);
          if (turn.roundText) publishText(turn.roundText, true);
        };
        let requestAt = this.now();
        // M6: a round that goes quiet for llmTimeoutMs fails (and the caller
        // hears the fallback line) instead of the call going silent.
        const timeout = new AbortController();
        const armTimeout = () => {
          clearTimeout(roundTimer);
          roundTimer = setTimeout(
            () => timeout.abort(new Error("llm timed out")),
            this.o.llmTimeoutMs ?? 10_000,
          );
        };
        armTimeout();
        // ADR 0012: a speculative request for these words is the first round.
        const prefetch = round === 0 ? turn.prefetch : null;
        let timing: LlmTiming;
        let stream: AsyncIterable<LlmEvent>;
        if (prefetch) {
          turn.prefetch = null;
          timing = prefetch.timing;
          requestAt = timing.t_request;
          turn.latencyDetails.t_llm_request ??= requestAt;
          const eotAt = turn.latencyDetails.t_end_of_turn;
          if (eotAt !== null) {
            turn.latencyDetails.speculative_head_start_ms = Math.max(0, eotAt - requestAt);
          }
          const stop = () => prefetch.abort.abort();
          signal.addEventListener("abort", stop, { once: true });
          timeout.signal.addEventListener("abort", stop, { once: true });
          stream = this.replay(prefetch);
        } else {
          timing = this.newTiming(requestAt, false);
          stream = this.o.providers.llm.stream(
            this.llmRequest(
              context,
              round,
              [...this.history],
              AbortSignal.any([signal, timeout.signal]),
              () => {
                requestAt = this.now();
                timing.t_request = requestAt;
                turn.latencyDetails.t_llm_request ??= requestAt;
              },
              (event) => noteProviderTiming(timing, event, this.now()),
            ),
          );
        }
        turn.latencyDetails.llm_timing = [...(turn.latencyDetails.llm_timing ?? []), timing];
        for await (const event of stream) {
          if (signal.aborted) return;
          if (timeout.signal.aborted) throw new Error("llm timed out");
          armTimeout();
          turn.latencyDetails.t_llm_request ??= requestAt;
          const eventAt = this.now();
          if (textMode === "probing" && holdDeadline !== undefined && eventAt >= holdDeadline) {
            releaseHeldText();
            if (signal.aborted) return;
          }
          if (!prefetch) noteLlmTiming(timing, event, eventAt);
          // "start" is not a token: the first LLM token stays as in section 3.
          if (event.type === "start") continue;
          turn.timings.t_llm_first_token ??= eventAt;
          if (event.type === "text") {
            if (event.text.trim()) turn.latencyDetails.t_llm_first_text ??= eventAt;
            const startsRound = turn.roundText === "";
            turn.roundText += event.text;
            if (textMode === "streaming") {
              publishText(event.text, startsRound);
            } else if (textMode === "probing" && holdDeadline === undefined) {
              holdDeadline = eventAt + holdMs;
              templateTimer = setTimeout(releaseHeldText, holdMs);
            }
          } else if (event.type === "tool_use_start") {
            if (event.name === "check_availability" && textMode === "probing") {
              textMode = "availability";
              clearTimeout(templateTimer);
            }
            // With templated answers, wait for the result: a templated
            // answer may be ready before a filler would finish.
            const deferred = this.o.templatedAnswers && event.name === "check_availability";
            if (context && !turn.text.trim() && !deferred)
              this.maybeFillAvailability(turn, event.name, requestAt);
          } else if (event.type === "tool_use") {
            calls.push({ id: event.id, name: event.name, input: event.input });
            // ADR 0012: start the tool now, while the message finishes.
            // Call-control tools wait for the round's end as before.
            if (
              this.o.earlyToolStart &&
              this.toolCtx &&
              !calls.some((c) => isControlTool(c.name))
            ) {
              turn.earlyTools ??= this.toolRunner(turn);
              turn.earlyTools.add({ id: event.id, name: event.name, input: event.input });
              turn.earlyPartial = event.partial ?? null;
            }
          } else if (event.type === "end") {
            end = event;
            if (event.usage) {
              turn.latencyDetails.llm_usage = [
                ...(turn.latencyDetails.llm_usage ?? []),
                event.usage,
              ];
            }
          }
        }
        clearTimeout(roundTimer);
        if (signal.aborted) return;
        if (timeout.signal.aborted) throw new Error("llm timed out");
        turn.roundOpen = false;
        const message = end?.message;
        const empty =
          !message ||
          (Array.isArray(message.content) ? message.content.length === 0 : !message.content);
        if (turn.earlyTools && (empty || end?.stopReason !== "tool_use")) {
          throw new Error("Model ended without a complete tool-use message");
        }
        const rememberRound = () => {
          if (message && !empty) this.history.push(message);
          turn.roundInHistory = true;
        };
        if (
          !turn.earlyTools &&
          (end?.stopReason !== "tool_use" || !calls.length || !this.toolCtx)
        ) {
          rememberRound();
          releaseHeldText();
          break;
        }

        // Transfer or voicemail (M6): the call acts, no data tools run.
        const control = calls.find((c) => isControlTool(c.name));
        if (control && this.o.phone) {
          releaseHeldText();
          cancelIdle();
          const said = splitter.flush();
          if (said) this.speak(turn, said);
          if (signal.aborted) return;
          rememberRound();
          const work = turn.earlyTools?.done() ?? Promise.resolve([]);
          turn.earlyTools = null;
          this.setToolWork(
            work.then((ran) => {
              this.pushUser(
                calls.map(
                  (c) =>
                    ran.find((r) => r.type === "tool_result" && r.toolUseId === c.id) ?? {
                      type: "tool_result" as const,
                      toolUseId: c.id,
                      content: JSON.stringify({ ok: true, handled_by: "call" }),
                    },
                ),
              );
            }),
          );
          await this.toolWork;
          if (signal.aborted) return;
          this.handleControlTool(turn, control);
          break;
        }

        // Only a detected availability lookup can hold text through the tools.
        if (textMode !== "availability") releaseHeldText();
        cancelIdle();
        const tookMs = this.now() - requestAt;
        turn.latencyDetails.tool_model_ms = (turn.latencyDetails.tool_model_ms ?? 0) + tookMs;
        const said = splitter.flush();
        if (said) this.speak(turn, said);
        const loneAvailability = calls.length === 1 && calls[0]?.name === "check_availability";
        const templating = this.o.templatedAnswers === true;
        if (
          calls.some(({ name }) => name === "check_availability") &&
          !(templating && loneAvailability) &&
          (!this.o.fillerTiming ||
            calls.some(
              (call) => call.name === "check_availability" && !turn.earlyTools?.hasResult(call.id),
            ))
        ) {
          this.maybeFillAvailability(turn, "check_availability", requestAt);
        }
        if (signal.aborted) return;
        rememberRound();
        // Early tools are already running; any call not started yet joins them.
        const runner = turn.earlyTools ?? this.toolRunner(turn);
        for (const call of calls) runner.add(call);
        turn.earlyTools = null;
        const work = runner.done();
        this.setToolWork(
          work.then((results) => {
            this.pushUser(results);
          }),
        );
        await this.toolWork;
        if (signal.aborted) return;

        const results = await work;
        const roundCalls: RoundCall[] = calls.map((c, i) => {
          const r = results[i];
          return r?.type === "tool_result"
            ? { name: c.name, input: c.input, content: r.content, isError: r.isError === true }
            : { name: c.name, input: c.input, content: "", isError: true };
        });
        for (const call of roundCalls) {
          if (call.name === "check_availability" && !call.isError) {
            turn.availabilityResults.push(call.content);
          }
        }
        if (templating) {
          noteBookings(this.bookingsMade, roundCalls);
          const answer = templatedAnswer(roundCalls, {
            bookings: this.bookingsMade,
            caller: this.callerDetails(),
            alreadySaid: turn.text,
          });
          if (answer) {
            this.speakTemplated(turn, answer);
            break;
          }
          // No template can replace the model's reply. Release its original
          // words before the next round, keeping the transcript and audio aligned.
          releaseHeldText();
          cancelIdle();
          const prefix = splitter.flush();
          if (prefix) this.speak(turn, prefix);
          // The model answers after all; the early filler applies again.
          if (loneAvailability && !this.o.fillerTiming) {
            this.maybeFillAvailability(turn, "check_availability", requestAt);
          }
        }
      }

      cancelIdle();
      const rest = splitter.flush();
      if (rest) this.speak(turn, rest);
      this.clearFiller(turn);
      turn.llmDone = true;
      turn.tts?.finish();
      this.maybeFinishTurn();
    } catch (error) {
      if (signal.aborted) return;
      this.turnFailed(turn, "llm", error as Error);
    } finally {
      cancelTextTimers();
      clearTimeout(roundTimer);
      signal.removeEventListener("abort", cancelTextTimers);
    }
  }

  /**
   * A round cut off (barge-in, error, timeout) after a tool already started
   * early (ADR 0012): the tool is not run again, and history gets the
   * assistant message as far as it was complete (thinking blocks included)
   * followed by the tool's results, so every tool call stays paired.
   */
  private pairEarlyTools(turn: AgentTurn): boolean {
    const early = turn.earlyTools;
    turn.earlyTools = null;
    if (!early || turn.roundInHistory) return false;
    turn.roundInHistory = true;
    const calls = early.calls;
    const message: LlmMessage = turn.earlyPartial ?? {
      role: "assistant",
      content: [
        ...(turn.roundText.trim() ? [{ type: "text" as const, text: turn.roundText }] : []),
        ...calls.map((c) => ({
          type: "tool_use" as const,
          id: c.id,
          name: c.name,
          input: c.input,
        })),
      ],
    };
    this.history.push(message);
    this.setToolWork(
      early.done().then((results) => {
        this.pushUser(results);
      }),
    );
    return true;
  }

  /** The per-turn context and tools every model request carries. */
  private requestContext() {
    return this.toolCtx
      ? {
          systemContext: buildSystemContext(this.toolCtx.tenant, this.toolCtx.now()),
          // Transfer and voicemail exist only on phone calls (M6).
          tools: toolDefinitions({ control: !!this.o.phone }),
        }
      : undefined;
  }

  private llmRequest(
    context: ReturnType<CallSession["requestContext"]>,
    round: number,
    messages: LlmMessage[],
    signal: AbortSignal,
    onRequestSent: () => void,
    onTiming: (event: LlmTimingEvent) => void,
  ): LlmRequest {
    return {
      system: this.systemPrompt,
      ...context,
      toolChoice: context ? (round >= MAX_TOOL_ROUNDS ? "none" : "auto") : undefined,
      messages,
      signal,
      onRequestSent,
      onTiming,
    };
  }

  private newTiming(at: number, speculative: boolean): LlmTiming {
    return {
      t_request: at,
      t_first_event: null,
      t_first_text: null,
      t_tool_ready: null,
      t_message_stop: null,
      output_tokens: null,
      thinking_blocks: 0,
      effort: this.o.providers.llm.effort ?? null,
      ...(speculative ? { speculative: true } : {}),
    };
  }

  private setToolWork(work: Promise<void>): void {
    this.toolWork = work;
    this.toolWorkPending = true;
    void work.finally(() => {
      if (this.toolWork === work) this.toolWorkPending = false;
    });
  }

  // ---- Speculative model request (ADR 0012) -------------------------------

  /**
   * At a final that does not sound unfinished, start the model request while
   * the end-of-turn timer still runs. Its events are only buffered.
   */
  private maybeSpeculate(): void {
    if (!this.o.speculativeLlm || this.ended || this.voicemail || this.current) return;
    if (this.held.length > 0 || this.toolWorkPending) return;
    const text = this.callerText.join(" ").trim();
    if (this.speculation?.text === text) return;
    this.discardSpeculation();
    if (!text || soundsIncomplete(text)) return;
    const abort = new AbortController();
    const spec: Speculation = {
      text,
      abort,
      events: [],
      done: false,
      error: null,
      wake: null,
      timing: this.newTiming(this.now(), true),
    };
    this.speculation = spec;
    // Exactly the messages runLlm will send once the turn starts.
    const messages = withUserMessage(this.history, text);
    const request = this.llmRequest(
      this.requestContext(),
      0,
      messages,
      abort.signal,
      () => {
        spec.timing.t_request = this.now();
      },
      (event) => noteProviderTiming(spec.timing, event, this.now()),
    );
    void (async () => {
      try {
        for await (const event of this.o.providers.llm.stream(request)) {
          if (abort.signal.aborted) break;
          noteLlmTiming(spec.timing, event, this.now());
          spec.events.push(event);
          spec.wake?.();
        }
      } catch (error) {
        spec.error = error;
      } finally {
        spec.done = true;
        spec.wake?.();
      }
    })();
  }

  /** The caller said more, or the turn went another way: abort, count, forget. */
  private discardSpeculation(): void {
    const spec = this.speculation;
    if (!spec) return;
    this.speculation = null;
    spec.abort.abort();
    this.discardedRequests.push({ ...spec.timing, discarded: true });
    this.o.log.debug({ callId: this.callId }, "speculative request discarded");
  }

  /** The speculation for exactly these words, if there is one that has not failed. */
  private takeSpeculation(answer: string): Speculation | null {
    const spec = this.speculation;
    if (!spec) return null;
    if (spec.text !== answer || (spec.done && spec.error)) {
      this.discardSpeculation();
      return null;
    }
    this.speculation = null;
    return spec;
  }

  /** Replay a speculation's buffered events, then its live ones. */
  private async *replay(spec: Speculation): AsyncIterable<LlmEvent> {
    let i = 0;
    for (;;) {
      const event = spec.events[i];
      if (event) {
        i += 1;
        yield event;
        continue;
      }
      if (spec.done) {
        if (spec.abort.signal.aborted) throw new Error("aborted");
        if (spec.error) throw spec.error;
        return;
      }
      await new Promise<void>((resolve) => {
        spec.wake = resolve;
      });
      spec.wake = null;
    }
  }

  /**
   * Speak a templated reply in place of the next model round, then record it
   * in the history as the assistant's answer after the tool result, so the
   * next model turn sees a consistent conversation (ADR 0008). The answer
   * goes to TTS at once; after a filler, its audio is buffered until the
   * filler's is done and then plays after FILLER_GAP_MS of silence (ADR 0009).
   */
  private speakTemplated(turn: AgentTurn, answer: string): void {
    turn.latencyDetails.answer_path = "templated";
    turn.latencyDetails.t_llm_first_text ??= this.now();
    this.startAnswerSegment(turn, turn.fillerSpoken ? FILLER_GAP_MS : 0);
    turn.roundSpoke = true;
    const delta = /\S$/.test(turn.text) ? ` ${answer}` : answer;
    turn.text += delta;
    this.send({ type: "agent.text", turnIdx: turn.idx, delta });
    for (const sentence of answer.split(/(?<=[.?!])\s+/)) this.speak(turn, sentence);
    this.history.push({ role: "assistant", content: answer });
  }

  /** What the caller has said so far in this call: name, phone number. */
  private callerDetails(): CallerDetails {
    const said = this.history
      .filter((m) => m.role === "user")
      .map((m) =>
        typeof m.content === "string"
          ? m.content
          : m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" "),
      )
      .join(" ");
    return { name: mentionsName(said), phone: mentionsPhoneNumber(said) };
  }

  /**
   * Runs a round's tool calls one after another, in the order added. Always
   * resolves, even after barge-in. With early tool start (ADR 0012) calls are
   * added while the model message is still streaming.
   */
  private toolRunner(turn: AgentTurn): ToolRunner {
    const ctx = this.toolCtx;
    const calls: ToolRunner["calls"] = [];
    const results: LlmContentBlock[] = [];
    let queued = 0;
    let tail: Promise<void> = Promise.resolve();
    let finished: Promise<LlmContentBlock[]> | null = null;
    const runOne = async (call: { id: string; name: string; input: unknown }) => {
      const startedAt = this.now();
      turn.activeToolStartedAt = startedAt;
      const r = ctx
        ? await runTool(ctx, call.name, call.input)
        : { content: JSON.stringify({ error: "tools_unavailable" }), isError: true, ok: false };
      turn.tToolEnd = this.now();
      turn.latencyDetails.tool_execution_ms =
        (turn.latencyDetails.tool_execution_ms ?? 0) + turn.tToolEnd - startedAt;
      turn.activeToolStartedAt = null;
      queued--;
      if (queued === 0 && this.o.fillerTiming) this.clearFiller(turn);
      results.push({
        type: "tool_result",
        toolUseId: call.id,
        content: r.content,
        isError: r.isError || undefined,
      });
      this.o.log.info({ turnIdx: turn.idx, tool: call.name, ok: r.ok }, "tool call");
      this.send({ type: "tool.call", turnIdx: turn.idx, name: call.name, ok: r.ok });
    };
    return {
      calls,
      hasResult: (id) =>
        results.some((result) => result.type === "tool_result" && result.toolUseId === id),
      add: (call) => {
        // A call already added (early) is never run twice.
        if (finished || calls.some((c) => c.id === call.id)) return;
        calls.push(call);
        turn.tToolStart ??= this.now();
        if (queued++ === 0) this.armFiller(turn);
        tail = tail.then(() => runOne(call));
      },
      done: () => {
        finished ??= tail.then(() => results);
        return finished;
      },
    };
  }

  /** Send a sentence of the reply to TTS. */
  private speak(turn: AgentTurn, sentence: string): void {
    if (turn !== this.current || turn.abort.signal.aborted) return;
    turn.replySpoken = true;
    // The first sentence of each LLM round may be the answer: the last
    // round's is (the first model text after the last tool round).
    if (!turn.roundSpoke && !turn.fixed) {
      turn.roundSpoke = true;
      this.startAnswerSegment(turn);
    }
    this.clearFiller(turn);
    this.pushTts(turn, sentence);
  }

  private pushTts(turn: AgentTurn, text: string): void {
    turn.pushedText.push(text);
    // While a dropped TTS stream reconnects, text waits in pushedText (M6).
    if (!turn.tts) return;
    turn.latencyDetails.t_tts_text_release ??= this.now();
    const current = turn.ttsSegments.at(-1);
    if (current) current.pushed = true;
    if (turn.answerSegment === turn.ttsSegments.length - 1) {
      turn.latencyDetails.t_answer_tts_release ??= this.now();
    }
    try {
      turn.tts.push(text);
    } catch (error) {
      this.turnFailed(turn, "tts", error as Error);
    }
  }

  private maybeFillAvailability(turn: AgentTurn, name: string, requestAt: number): void {
    const budget = this.o.toolFillerMs ?? 0;
    // The caller has already waited through the budget, with a lookup and
    // another model round still ahead. Acknowledge as soon as we know.
    if (name === "check_availability" && budget > 0 && this.now() - requestAt >= budget) {
      this.speakFiller(turn);
    }
  }

  /**
   * While a tool round runs with nothing said yet, speak one short filler line
   * after toolFillerMs, at most once per turn.
   */
  private armFiller(turn: AgentTurn): void {
    const ms = this.o.toolFillerMs ?? 0;
    if (ms <= 0 || turn.fillerSpoken || turn.fillerTimer || turn.replySpoken) return;
    if (turn.timings.t_playback_start !== null) return;
    turn.fillerTimer = setTimeout(() => {
      turn.fillerTimer = null;
      this.speakFiller(turn);
    }, ms);
  }

  private speakFiller(turn: AgentTurn): void {
    if (turn !== this.current || turn.abort.signal.aborted || turn.replySpoken || turn.fillerSpoken)
      return;
    this.clearFiller(turn);
    turn.fillerSpoken = true;
    turn.fillerAt = this.now();
    this.send({ type: "agent.text", turnIdx: turn.idx, delta: `${TOOL_FILLER_LINE} ` });
    this.pushTts(turn, TOOL_FILLER_LINE);
    // With Aura, Flush completes the filler so its synthesis does not hold
    // the answer's context when the tool returns.
    if (this.o.fillerTiming) turn.tts?.finish();
  }

  private clearFiller(turn: AgentTurn): void {
    if (turn.fillerTimer) clearTimeout(turn.fillerTimer);
    turn.fillerTimer = null;
  }

  private onTtsAudio(turn: AgentTurn, pcm: Uint8Array): void {
    if (turn !== this.current || turn.abort.signal.aborted) return;
    if (turn.timings.t_tts_first_byte === null) turn.timings.t_tts_first_byte = this.now();
    turn.lastAudioAt = this.now();
    if (this.format === "mulaw8k") {
      const bytes = Buffer.concat([turn.remainder, pcm]);
      const end = bytes.length - (bytes.length % MULAW_FRAME_BYTES);
      for (let off = 0; off < end; off += MULAW_FRAME_BYTES) {
        this.enqueueAudio(turn, bytes.subarray(off, off + MULAW_FRAME_BYTES));
      }
      turn.remainder = Buffer.from(bytes.subarray(end));
    } else {
      const frameBytes = AGENT_FRAME_SAMPLES * BYTES_PER_SAMPLE;
      for (let off = 0; off < pcm.byteLength; off += frameBytes) {
        this.enqueueAudio(turn, pcm.subarray(off, off + frameBytes));
      }
    }
  }

  private enqueueAudio(turn: AgentTurn, frame: Uint8Array): void {
    if (!this.outbound.enqueue(frame)) {
      this.o.log.warn({ turnIdx: turn.idx }, "outbound audio queue full; dropping frame");
      return;
    }
    turn.framesEnqueued += 1;
    turn.audioMsEnqueued += audioDurationMs(this.format, frame.byteLength);
  }

  /** Called for every agent audio frame actually written to the socket. */
  private onFrameSent(frame: Uint8Array): void {
    const turn = this.current;
    if (!turn) return;
    if (turn.fixed === "notice" && this.disclosureStartedAt === null) {
      this.disclosureStartedAt = this.now();
    }
    if (turn.timings.t_playback_start === null) {
      this.commitPhoneFragment();
      // CONTRIBUTING.md section 3: playback start = first agent audio byte sent.
      turn.timings.t_playback_start = this.now();
      this.sm.to("speaking");
    }
    const ms = audioDurationMs(this.format, frame.byteLength);
    turn.audioMsSent += ms;
    const playAt = Math.max(this.now(), turn.playEnd);
    turn.framePlayAt.push(playAt);
    turn.playEnd = playAt + ms;
  }

  /** Once LLM, TTS and the outbound queue are all done, wait out playback, then finish. */
  private maybeFinishTurn(): void {
    const turn = this.current;
    if (!turn?.llmDone || !turn.ttsDone || this.outbound.queued > 0) return;
    if (turn.finishTimer || turn.playbackMark) return;
    if (!turn.fixed && !turn.text.trim() && !turn.fillerSpoken) {
      this.turnFailed(turn, "llm", new Error("turn finished without a spoken reply"));
      return;
    }
    if (this.o.transport.sendPlaybackMark) {
      if (turn.fixed === "notice" && !turn.audioMsSent) {
        this.turnFailed(turn, "tts", new Error("recording notice produced no audio"));
        return;
      }
      if (this.o.transport.isOpen()) {
        turn.playbackMark = `turn-${turn.idx}-${turn.fixed ?? "reply"}`;
        this.o.transport.sendPlaybackMark(turn.playbackMark);
      }
      return;
    }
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
    this.clearFiller(turn);
    this.recordAgentTurn(turn, "completed", null, null, null);
    this.sm.to("listening");
    if (turn.fixed === "goodbye") {
      // A browser session has no phone line to hang up: end it here (drain).
      if (this.o.phone) this.o.phone.close("completed");
      else void this.end("completed");
    } else if (turn.afterPlayback) {
      turn.afterPlayback();
    } else {
      this.answerHeld();
    }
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
    clearPlayback = false,
  ): void {
    this.current = null;
    this.bargeInCandidate = null;
    if (turn.finishTimer) clearTimeout(turn.finishTimer);
    this.clearFiller(turn);
    this.outbound.clear();

    const audible = turn.timings.t_playback_start !== null;
    let playbackStop: number | null = null;
    if (audible && (clearPlayback || reason === "barge_in" || reason === "provider_error")) {
      this.send({ type: "playback.stop", turnIdx: turn.idx, reason: "barge_in" });
      playbackStop = this.now();
    }
    turn.abort.abort();
    // A synchronous provider failure can stop a turn before it adopts its request.
    if (turn.prefetch) {
      turn.prefetch.abort.abort();
      turn.latencyDetails.llm_timing = [
        ...(turn.latencyDetails.llm_timing ?? []),
        { ...turn.prefetch.timing, discarded: true },
      ];
      turn.latencyDetails.speculative = "discarded";
      turn.latencyDetails.speculative_discarded =
        (turn.latencyDetails.speculative_discarded ?? 0) + 1;
      turn.prefetch = null;
    }
    for (const segment of turn.ttsSegments) segment.stream.cancel();
    // The caller heard part of the round that was still streaming, so it
    // belongs in the history. Finished rounds are already there.
    const paired = this.pairEarlyTools(turn);
    if (!paired && audible && turn.roundOpen && turn.roundSpoke && turn.roundText.trim()) {
      this.history.push({ role: "assistant", content: turn.roundText.trim() });
    }
    const isBargeIn = reason === "barge_in";
    if (isBargeIn) turn.latencyDetails.barge_in_stage = bargeInStage(turn, this.now());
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
        bargeInStage: isBargeIn ? turn.latencyDetails.barge_in_stage : undefined,
      },
      "agent turn stopped",
    );
  }

  /**
   * A provider failed during a turn (M6 failure policy, ADR 0011):
   *   - TTS before any audio played: retry once on a new stream, after a
   *     backoff, with the same text (nothing was heard, so nothing repeats);
   *   - TTS after audio played: stop there, do not repeat, keep listening;
   *   - LLM error or timeout, or a TTS retry that failed: the fallback line,
   *     then voicemail on a phone call;
   *   - a fixed line that itself cannot be spoken: hang up, recorded as failed.
   */
  private turnFailed(turn: AgentTurn, stage: "llm" | "tts", error: Error): void {
    if (turn !== this.current) return;
    this.providerError(stage, error);
    this.noteFailure(stage);
    if (stage === "tts" && this.retryTts(turn)) return;
    const partlyHeard = stage === "tts" && turn.audioMsSent > 0;
    this.stopTurn(turn, "provider_error");
    if (turn.fixed) {
      this.o.log.warn({ callId: this.callId, stage }, "fixed line failed; ending call");
      if (this.o.phone) this.o.phone.close("failed");
      else void this.end("failed");
      return;
    }
    if (partlyHeard) {
      this.answerHeld();
      return;
    }
    this.fallback(stage);
  }

  /** Retry a turn's TTS once if no audio has gone out yet. */
  private retryTts(turn: AgentTurn): boolean {
    if (turn.ttsRetried || turn.audioMsSent > 0 || turn.framesEnqueued > 0) return false;
    turn.ttsRetried = true;
    for (const segment of turn.ttsSegments) segment.stream.cancel();
    turn.ttsSegments = [];
    turn.activeSegment = 0;
    turn.answerSegment = null;
    turn.remainder = Buffer.alloc(0);
    turn.tts = null;
    turn.ttsDone = false;
    const text = [...turn.pushedText];
    turn.pushedText = [];
    setTimeout(() => {
      if (turn !== this.current || turn.abort.signal.aborted) return;
      this.o.log.info({ callId: this.callId, stage: "tts" }, "tts reconnecting");
      try {
        turn.tts = this.openTts(turn);
        // Sentences pushed while reconnecting were queued in pushedText too.
        for (const sentence of [...text, ...turn.pushedText.splice(0)])
          this.pushTts(turn, sentence);
        if (turn.llmDone) turn.tts.finish();
      } catch (error) {
        this.turnFailed(turn, "tts", error as Error);
      }
    }, this.o.reconnectBackoffMs ?? 250);
    return true;
  }

  /** Count a provider failure on the call row, in telemetry and in the log. */
  private noteFailure(stage: FailureStage): void {
    this.telemetry.failure(stage);
    this.o.log.warn({ callId: this.callId, stage }, "call failure");
    if (!this.callId) return;
    const callId = this.callId;
    void this.track(
      this.o.store
        .recordFailure(callId, this.o.tenantId, stage)
        .catch((error: Error) =>
          this.o.log.warn({ err: error.message, callId }, "failed to record failure"),
        ),
    );
  }

  /** Say the fallback line instead of going silent; on a phone call, then voicemail. */
  private fallback(stage: FailureStage): void {
    if (this.ended || this.voicemail) return;
    if (this.current) this.stopTurn(this.current, "provider_error");
    this.held = [];
    this.o.log.warn({ callId: this.callId, stage }, "fallback line");
    if (this.o.phone) {
      this.speakLine(FAILURE_VOICEMAIL_LINE, () => this.enterVoicemail("failure"));
    } else if (stage === "asr") {
      // The browser demo cannot listen without ASR: say so and end.
      this.speakLine(FAILURE_LINE, () => void this.end("failed"));
    } else {
      this.speakLine(FAILURE_LINE, () => this.answerHeld());
    }
  }

  /** Start a fixed-line turn; `then` runs after it has played. */
  private speakLine(text: string, then: (() => void) | null): void {
    this.startAgentTurn("", null, null, null, "line", null, { text, then });
  }

  /** transfer_to_human or leave_voicemail from the model (M6). */
  private handleControlTool(turn: AgentTurn, call: { name: string; input: unknown }): void {
    if (call.name === "leave_voicemail") {
      this.answerWith(turn, VOICEMAIL_PROMPT, () => this.enterVoicemail("requested"));
      return;
    }
    const reason =
      typeof (call.input as { reason?: unknown })?.reason === "string"
        ? ((call.input as { reason: string }).reason ?? "")
        : "";
    const to = this.toolCtx?.tenant.transferPhone ?? null;
    if (!to || !this.o.telephony || !this.o.phone) {
      this.answerWith(turn, NO_TRANSFER_LINE, () => this.enterVoicemail("no_transfer_number"));
      return;
    }
    this.answerWith(turn, TRANSFER_LINE, () => void this.transfer(to, reason));
  }

  /** A fixed answer inside a model turn, recorded in history; `then` runs after it plays. */
  private answerWith(turn: AgentTurn, text: string, then: () => void): void {
    this.startAnswerSegment(turn);
    turn.roundSpoke = true;
    const delta = /\S$/.test(turn.text) ? ` ${text}` : text;
    turn.text += delta;
    this.send({ type: "agent.text", turnIdx: turn.idx, delta });
    this.pushTts(turn, text);
    turn.replySpoken = true;
    turn.afterPlayback = then;
    this.history.push({ role: "assistant", content: text });
  }

  /** Hand the live call to the tenant's transfer number, then end our side. */
  private async transfer(to: string, reason: string): Promise<void> {
    const phone = this.o.phone;
    const telephony = this.o.telephony;
    if (!phone || !telephony || !this.callId || this.ended) return;
    const summary =
      `Parley transfer: ${redactPii(reason || "the caller asked for a person")}`.slice(0, 200);
    try {
      await telephony.transfer({ providerCallId: phone.providerCallId, to, summary });
    } catch (error) {
      this.o.log.warn(
        { callId: this.callId, err: (error as Error).message },
        "transfer failed; offering voicemail",
      );
      this.speakLine(NO_TRANSFER_LINE, () => this.enterVoicemail("no_transfer_number"));
      return;
    }
    this.callEnding = { outcome: "transferred", transferToLast4: to.replace(/\D/g, "").slice(-4) };
    this.telemetry.transfer();
    this.o.log.info({ callId: this.callId }, "call transferred");
    const callId = this.callId;
    await this.track(
      this.o.store
        .recordTransfer(callId, this.o.tenantId)
        .catch((error: Error) =>
          this.o.log.warn({ err: error.message, callId }, "failed to audit transfer"),
        ),
    );
    phone.close("completed");
  }

  /**
   * Voicemail (M6): from here the caller's words are only collected, and
   * the call ends when they hang up or after voicemailMaxMs. The disclosure
   * has already played, so consent rules from M5 hold.
   */
  private enterVoicemail(reason: VoicemailReason): void {
    if (this.ended || this.voicemail || !this.o.phone) return;
    const phone = this.o.phone;
    this.held = [];
    this.callerText = [];
    this.callEnding = { outcome: "voicemail", voicemailReason: reason };
    this.voicemail = {
      reason,
      parts: [],
      timer: setTimeout(() => phone.close("completed"), this.o.voicemailMaxMs ?? 120_000),
    };
    this.telemetry.voicemail(reason);
    this.o.log.info({ callId: this.callId, reason }, "voicemail started");
  }

  /** The voicemail as one caller turn: its transcript (masked like any turn text). */
  private saveVoicemailTurn(): void {
    const vm = this.voicemail;
    if (!vm) return;
    this.saveTurn({
      idx: this.nextIdx++,
      role: "caller",
      text: vm.parts.join(" "),
      timings: null,
      interrupted: false,
      endReason: null,
      eotTrigger: null,
      bargeInSource: null,
      tToolStart: null,
      tToolEnd: null,
      fillerSpoken: false,
      tBargeInStart: null,
      tPlaybackStop: null,
    });
  }

  private recordAgentTurn(
    turn: AgentTurn,
    endReason: EndReason,
    bargeInStart: number | null,
    playbackStop: number | null,
    bargeInSource: BargeInSource | null,
  ): void {
    this.commitPhoneFragment();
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
      toolMs:
        turn.tToolStart !== null && turn.tToolEnd !== null ? turn.tToolEnd - turn.tToolStart : null,
      fillerSpoken: turn.fillerSpoken,
    });
    this.telemetry.turnRecorded({
      idx: turn.idx,
      endReason,
      timings: turn.timings,
      latencyDetails: turn.latencyDetails,
      tToolStart: turn.tToolStart,
      tToolEnd: turn.tToolEnd,
    });
    this.saveTurn({
      idx: turn.idx,
      role: "agent",
      text: (turn.fillerSpoken ? `${TOOL_FILLER_LINE} ${turn.text}` : turn.text).trim(),
      tToolStart: turn.tToolStart,
      tToolEnd: turn.tToolEnd,
      fillerSpoken: turn.fillerSpoken,
      timings: turn.timings,
      latencyDetails: {
        ...turn.latencyDetails,
        ...(turn.fixed
          ? {}
          : {
              t_answer_audio: answerAudioAt(turn),
              offered_starts: offeredStarts(turn.text, turn.availabilityResults),
            }),
        tool_execution_ms:
          turn.activeToolStartedAt === null
            ? turn.latencyDetails.tool_execution_ms
            : (turn.latencyDetails.tool_execution_ms ?? 0) + this.now() - turn.activeToolStartedAt,
      },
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
    if (this.o.transport.isOpen()) this.o.transport.sendMessage(message);
  }
}

/**
 * What a barge-in interrupted (ADR 0009), so a real run can attribute
 * barge-in latency: the filler, a templated answer buffered behind it (its
 * audio not yet playing), the templated answer, or model text.
 */
function bargeInStage(turn: AgentTurn, now: number): BargeInStage {
  if (turn.latencyDetails.answer_path === "templated") {
    const answerAt = answerAudioAt(turn);
    const buffered = answerAt === null || answerAt > now;
    return turn.fillerSpoken && buffered ? "template_wait" : "templated_text";
  }
  if (turn.replySpoken) return "model_text";
  if (turn.fillerSpoken) return "filler";
  return "other";
}

/** When the answer segment's first frame started playing, if it did. */
function answerAudioAt(turn: AgentTurn): number | null {
  const start =
    turn.answerSegment === null ? null : turn.ttsSegments[turn.answerSegment]?.startFrame;
  return start == null ? null : (turn.framePlayAt[start] ?? null);
}

/** Tool calls of one round, run in order (ADR 0012: possibly started early). */
interface ToolRunner {
  readonly calls: { id: string; name: string; input: unknown }[];
  hasResult(id: string): boolean;
  add(call: { id: string; name: string; input: unknown }): void;
  /** All added calls' results, in order; adding after this is ignored. */
  done(): Promise<LlmContentBlock[]>;
}

/** history plus a user message, merged into a trailing user message of tool results. */
function withUserMessage(
  history: readonly LlmMessage[],
  content: string | LlmContentBlock[],
): LlmMessage[] {
  const last = history.at(-1);
  if (last?.role === "user" && Array.isArray(last.content)) {
    const extra: LlmContentBlock[] =
      typeof content === "string" ? [{ type: "text", text: content }] : content;
    return [...history.slice(0, -1), { role: "user", content: [...last.content, ...extra] }];
  }
  return [...history, { role: "user", content }];
}

/** Record one LLM event's moment on a request's timing (ADR 0012). */
function noteLlmTiming(timing: LlmTiming, event: LlmEvent, at: number): void {
  timing.t_first_event ??= at;
  if (event.type === "text") timing.t_first_text ??= at;
  else if (event.type === "tool_use") timing.t_tool_ready ??= at;
  else if (event.type === "end") {
    timing.t_message_stop ??= at;
    timing.output_tokens = event.outputTokens ?? timing.output_tokens;
    timing.thinking_blocks = event.thinkingBlocks ?? timing.thinking_blocks;
  }
}

/** Raw provider events keep timing accurate even with early tool execution off. */
function noteProviderTiming(timing: LlmTiming, event: LlmTimingEvent, at: number): void {
  switch (event.type) {
    case "first_event":
      timing.t_first_event ??= at;
      break;
    case "first_text":
      timing.t_first_text ??= at;
      break;
    case "tool_ready":
      timing.t_tool_ready ??= at;
      break;
    case "thinking":
      timing.thinking_blocks++;
      break;
    case "message_stop":
      timing.t_message_stop = at;
      timing.output_tokens = event.outputTokens ?? null;
      break;
  }
}
