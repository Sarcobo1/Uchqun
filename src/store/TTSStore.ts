import {AppState, AppStateStatus, NativeModules, Platform} from 'react-native';

import {
  makeAutoObservable,
  observable,
  reaction,
  runInAction,
  when,
} from 'mobx';
import {makePersistable} from 'mobx-persist-store';
import AsyncStorage from '@react-native-async-storage/async-storage';
import DeviceInfo from 'react-native-device-info';
import type {
  StreamProgressEvent,
  SupertonicLanguage,
} from '@pocketpalai/react-native-speech';

import {
  ensureVoiceFile,
  getEngine,
  getNeuralEngine,
  getPhononSupport,
  SupertonicEngine,
  TTS_MIN_RAM_BYTES,
  TTS_PREVIEW_SAMPLE,
  SUPERTONIC_MODEL_ESTIMATED_BYTES,
  KOKORO_MODEL_ESTIMATED_BYTES,
  KITTEN_MODEL_ESTIMATED_BYTES,
  PHONON_MODEL_ESTIMATED_BYTES,
  ttsRuntime,
} from '../services/tts';
import type {
  EngineId,
  NeuralEngineId,
  StreamOptions,
  StreamingHandle,
  SupertonicSteps,
  Voice,
} from '../services/tts';
import {
  ThinkingStripper,
  pickThinkingPlaceholder,
} from '../services/tts/thinkingStripper';
import {
  DEFAULT_SPEECH_PRESET,
  SPEECH_PRESETS,
  VOICE_ENDPOINT_HANG_MS,
  VOICE_FIRST_CHUNK_HOLD_MS,
  VOICE_REPLY_AUDIO_WAIT_MS,
} from '../services/voice/constants';
import type {SpeechPresetId} from '../services/voice/constants';
import {firstSpokenSentence} from '../services/voice/speechStream';
import {speechReasonOf} from '../services/voice/types';
import type {ModelVoiceSink} from '../services/voice/types';
import {logPerf, markTurn} from '../utils/mediaPerf';
import {fromByteArray} from 'base64-js';
import {neuralAudioPlayer} from '@pocketpalai/react-native-speech/engine-sdk';
import {float32PcmToWav} from '../services/voice/wav';
import {vtrace} from '../utils/voiceTrace';
import {chatSessionStore} from './ChatSessionStore';

/**
 * Discriminated union describing what the store is currently doing.
 *
 * - `idle`: nothing playing, no streaming session active.
 * - `streaming`: an assistant message is still being produced; `handle`
 *   receives token deltas via `onAssistantMessageChunk`.
 * - `playing`: a full-text utterance is playing (replay path / fallback).
 */
export type TTSPlaybackState =
  | {mode: 'idle'}
  | {mode: 'streaming'; messageId: string; handle: StreamingHandle}
  | {mode: 'playing'; messageId: string};

/**
 * State machine for a neural-engine model download lifecycle.
 * Derived from the engine's `isInstalled()` on `init()` — never
 * persisted; the source of truth is the file system.
 */
export type NeuralDownloadState =
  | 'not_installed'
  | 'downloading'
  | 'ready'
  | 'error';

/** Alias preserved for external consumers that imported the v1.2 name. */
export type SupertonicDownloadState = NeuralDownloadState;

export type {NeuralEngineId};

const DEFAULT_SUPERTONIC_STEPS: SupertonicSteps = 5;

/**
 * Default Supertonic synthesis language: `na` ("Auto"), the trained
 * language-agnostic tag in the v3 model. New and existing users start here
 * (existing users have no persisted key, so hydration leaves it at `na`).
 */
const DEFAULT_SUPERTONIC_LANGUAGE: SupertonicLanguage = 'na';

const previewMessageId = (voice: Voice): string =>
  `preview:${voice.engine}:${voice.id}`;

/** A voice reply's stream and its first-chunk hold. */
type VoiceStream = {
  messageId: string;
  held: string[] | null;
  holdTimer: ReturnType<typeof setTimeout> | null;
  chars: number;
};

/** A thrown error, in the one line a status subtitle can carry. */
const shortReason = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).slice(0, 80);

/**
 * Store that coordinates text-to-speech playback.
 *
 * Availability gate: `isTTSAvailable` is the single boolean every TTS-aware
 * surface reads. It is derived from `deviceMeetsMemory` (set once in `init()`
 * from `DeviceInfo.getTotalMemory()`) and `userTTSOverride` (a persisted user
 * choice). See architecture/tts.md §4a for the formula. The lifecycle hooks
 * registered in `init()` (AppState listener, session reaction, isInstalled
 * checks) run unconditionally so a low-memory user opting in mid-session has
 * a safe runtime — see architecture/tts.md §4e.
 *
 * Streaming: `useChatSession` calls three hooks as an assistant message is
 * produced — `onAssistantMessageStart`, `onAssistantMessageChunk`, and
 * `onAssistantMessageComplete`. The first creates a `StreamingHandle`, the
 * second feeds deltas into it, the third flushes the remaining buffer. If
 * `start` is missed (e.g., voice picked mid-message) `complete` falls back
 * to the full-text `play()` path.
 *
 * A voice session whose model voices its own replies (`setModelVoice`) keeps
 * the same three hooks and the same handle contract, but buffers: the model
 * needs the finished text before it can make a single sample. A reply the
 * model's voice declines goes to `play()` without a word about it.
 */
export class TTSStore {
  // Set once in init() from getTotalMemory() >= TTS_MIN_RAM_BYTES; never
  // re-checked. RAM doesn't change at runtime. See architecture/tts.md §1a.
  deviceMeetsMemory: boolean = false;
  // Tristate persisted user choice. null = not set (mirrors deviceMeetsMemory).
  // See architecture/tts.md §4a, D1.
  userTTSOverride: boolean | null = null;
  private initialized: boolean = false;

  /**
   * The TTS availability gate. Single boolean every TTS-aware surface reads.
   * Derived from `userTTSOverride` and `deviceMeetsMemory` per the formula
   * in architecture/tts.md §4a.1: an explicit user override wins; otherwise
   * the device-memory default applies.
   */
  get isTTSAvailable(): boolean {
    if (this.userTTSOverride === true) {
      return true;
    }
    if (this.userTTSOverride === false) {
      return false;
    }
    return this.deviceMeetsMemory;
  }

  // Runtime playback state (discriminated union)
  playbackState: TTSPlaybackState = {mode: 'idle'};

  /**
   * Sub-phase of single-utterance playback (`play` / `preview`):
   * `'preparing'` while the model/engine loads or synthesizes before the first
   * audio sample reaches output, then `'speaking'` once audio actually plays.
   */
  playbackPhase: 'idle' | 'preparing' | 'speaking' = 'idle';

  /**
   * Utterances handed to a player that have not finished sounding.
   *
   * `playbackState` cannot be the only thing a hands-free session waits on:
   * `play()` publishes idle from its own `stop()` before the audio it is about to
   * say exists, and one reply is often said by two voices in a row. The count is
   * raised over the whole hand-off, so the gap between two pieces, a rebuffer, a
   * handoff to the device voice and an underrun all still read as speaking.
   *
   * Read `audioIsSettled` rather than this; the number is public only so a log
   * line can say how much audio is still owed.
   */
  pendingAudio = 0;
  /**
   * What the phone last started saying out loud, and when it started. A voice
   * session reads these to tell the user's next turn apart from its own reply
   * coming back through the microphone.
   */
  lastSpokenText = '';
  lastSpokenAt = 0;

  /**
   * Whether a hands-free session may listen: no stream open, nothing playing, and
   * no utterance still owed to a player.
   */
  get audioIsSettled(): boolean {
    return this.playbackState.mode === 'idle' && this.pendingAudio === 0;
  }

  /** True while a voice-mode session is open; it speaks every reply. */
  voiceOutputActive: boolean = false;
  private holdFirstChunk: boolean = false;
  /** Message id of the voice reply whose speech has begun playing. */
  voiceSpeechStarted: string | null = null;
  /** Message id of the last voice reply whose speech failed. */
  voiceStreamFailed: string | null = null;
  /** Why that reply was not spoken, in one line, for the session UI. */
  speechReason: string | null = null;
  private voiceStream: VoiceStream | null = null;
  /** The OS voice, looked up once: it is the last one that can still speak. */
  private systemVoice: Voice | null | undefined = undefined;

  // Persisted user preferences
  autoSpeakEnabled: boolean = false;
  currentVoice: Voice | null = null;
  /**
   * Supertonic diffusion-step count. Persisted so a user's quality
   * preference survives restart. Missing values default to 5 on first load.
   */
  supertonicSteps: SupertonicSteps = DEFAULT_SUPERTONIC_STEPS;
  /**
   * Supertonic synthesis language. Persisted so the user's choice survives
   * restart. Defaults to `na` ("Auto", language-agnostic). Read at every
   * Supertonic synthesis entry point and passed explicitly so the engine
   * default never governs. See architecture/tts.md §4a.
   */
  supertonicLanguage: SupertonicLanguage = DEFAULT_SUPERTONIC_LANGUAGE;

  /**
   * Debug: never use the model's own voice, even when it has one, so a device
   * run can compare the two voices of the same reply. Persisted because the
   * comparison spans restarts.
   */
  forceTTSFallback: boolean = false;
  /**
   * Debug: the language handed to the model's `tts` template. Empty lets the
   * template use its own default, which is what a model is shipped to do.
   */
  speechLanguage: string = '';
  /**
   * Play a model-voice reply in pieces as it is synthesized, instead of
   * waiting for the whole clip. Off is the old behavior, and the number the
   * first-audio times are read against; a piece that cannot be cut at a pause
   * is the cost of it.
   */
  streamSpeech: boolean = true;
  /**
   * Voice mode asks for a reply of one or two sentences, which is what keeps
   * the first piece of audio short enough to hear quickly. Off leaves the
   * prompt as the app wrote it.
   */
  voiceShortAnswers: boolean = true;
  /**
   * What to do when the model's voice is clearly generating slower than it can
   * speak. `wait` holds a bigger buffer and accepts a slow start; `system` lets
   * the device voice finish a reply the model's voice is falling behind on.
   * The listener is left waiting for nothing in the second case, so it is the
   * default and `wait` is the opt-out.
   */
  slowSpeech: 'wait' | 'system' = 'system';

  /**
   * The least audio a streamed reply holds before its first sound, in seconds.
   * Small starts sooner and stutters more; the preset row moves it.
   */
  speechJitterSeconds: number =
    SPEECH_PRESETS[DEFAULT_SPEECH_PRESET].jitterSeconds;

  /**
   * Decode the utterance on a KV sequence of its own and drop only that
   * sequence, so the conversation's prefix survives being spoken and the next
   * turn does not pay a full prefill for it. Off spends the cache every reply.
   */
  speechKeepCache: boolean = true;

  /**
   * Voice one throwaway syllable when a voice session opens, so the first real
   * reply is not the one that pays for building the speech generator.
   */
  speechPrewarm: boolean = true;

  /**
   * Say the first sentence with the device voice as soon as it is complete,
   * while the model is still choosing its second one, and let the model's own
   * voice take over from the next sentence.
   *
   * The model cannot do this itself: one context serves one thing at a time
   * (`ContextClaim` throws "Context is busy" rather than waiting), so a sample
   * cannot be asked for until the text generation has ended. The device voice is
   * a separate pipeline, so it can — which buys the listener the whole length of
   * the text generation and one speech prefill, at the cost of hearing two
   * voices in one reply. Off is the default because the single voice is the
   * quieter surprise; the number this moves is `toFirstAudio`.
   */
  speechFastStart: boolean = false;

  /**
   * How long the mic waits on silence before it calls the sentence finished
   * (ms). It is the one stage of a voice turn the listener does not hear as
   * thinking — the answer could already be on its way — so a short one is the
   * cheapest latency there is, and too short a one cuts off whoever pauses to
   * think. `VOICE_ENDPOINT_HANG_MS` is the tuned default.
   */
  voiceEndpointMs: number = VOICE_ENDPOINT_HANG_MS;

  // UI state
  isSetupSheetOpen: boolean = false;
  /** Free disk bytes, refreshed each time the setup sheet opens. */
  freeDiskBytes: number | null = null;

  // Per-engine model lifecycle — derived state, NOT persisted.
  supertonicDownloadState: NeuralDownloadState = 'not_installed';
  supertonicDownloadProgress: number = 0;
  supertonicDownloadError: string | null = null;

  kokoroDownloadState: NeuralDownloadState = 'not_installed';
  kokoroDownloadProgress: number = 0;
  kokoroDownloadError: string | null = null;

  kittenDownloadState: NeuralDownloadState = 'not_installed';
  kittenDownloadProgress: number = 0;
  kittenDownloadError: string | null = null;

  phononDownloadState: NeuralDownloadState = 'not_installed';
  phononDownloadProgress: number = 0;
  phononDownloadError: string | null = null;

  /** Whether the add-on's probe said Phonon runs here, this session. */
  phononSupported: boolean = false;

  // Idempotency guard for the auto-speak path.
  lastSpokenMessageId: string | null = null;

  private appStateSubscription: {remove: () => void} | null = null;
  private sessionReactionDispose: (() => void) | null = null;
  /**
   * Voice id pending restore after a forced engine re-download (e.g. Kokoro
   * FP16 → FP32 migration). When `init()` finds a persisted voice whose
   * engine reports not-installed, the voice id is stashed here so the next
   * successful download of that engine can restore the user's selection
   * instead of falling back to `voices[0]`. Reset to null after restore.
   * Map keyed by engine id; only neural engines participate.
   */
  private pendingVoiceRestore: Partial<Record<NeuralEngineId, string>> = {};

  // Per-streaming-session state for stripping `<think>…</think>` markup.
  private streamStripper: ThinkingStripper | null = null;
  private streamPlaceholderEmitted: boolean = false;

  /**
   * Set for a voice session whose model voices its own replies. A reference,
   * not a deep object: the sink is a pair of callbacks owned by the session
   * controller, which installs it on the way in and clears it on the way out.
   */
  private modelVoice: ModelVoiceSink | null = null;

  constructor() {
    makeAutoObservable<
      TTSStore,
      'holdFirstChunk' | 'voiceStream' | 'modelVoice'
    >(
      this,
      {
        holdFirstChunk: false,
        voiceStream: false,
        modelVoice: observable.shallow,
      },
      {autoBind: true},
    );
    makePersistable(this, {
      name: 'TTSStore',
      // `autoSpeakEnabled` is intentionally NOT persisted: the app must never
      // read assistant replies out loud on launch. The user can turn it on for
      // the current session from the voice menu, and it resets to off.
      properties: [
        'currentVoice',
        'supertonicSteps',
        'supertonicLanguage',
        'userTTSOverride',
        'forceTTSFallback',
        'speechLanguage',
        'streamSpeech',
        'voiceShortAnswers',
        'slowSpeech',
        'speechJitterSeconds',
        'speechKeepCache',
        'speechPrewarm',
        'speechFastStart',
        'voiceEndpointMs',
      ],
      storage: AsyncStorage,
    });
  }

  /**
   * Initialize the store. Idempotent — safe to call multiple times; only the
   * first call does work.
   */
  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }
    this.initialized = true;

    let totalMemory = 0;
    try {
      totalMemory = await DeviceInfo.getTotalMemory();
    } catch (err) {
      console.warn('[TTSStore] getTotalMemory failed:', err);
      totalMemory = 0;
    }

    runInAction(() => {
      this.deviceMeetsMemory = totalMemory >= TTS_MIN_RAM_BYTES;
    });

    await this.refreshPhononSupport();

    // Lifecycle hooks below run UNCONDITIONALLY — see architecture/tts.md §4e
    // and I8. A user on a low-memory device may flip `userTTSOverride = true`
    // mid-session, at which point the AppState listener and session reaction
    // must already be in place. The four call-site guards in `play`,
    // `preview`, `onAssistantMessageStart`, `onAssistantMessageComplete`
    // (plus component-level guards) remain the gate on user-visible work.

    // Derive each neural engine's install state from disk in parallel.
    const neuralIds = Object.keys(
      TTSStore.ENGINE_ESTIMATED_BYTES,
    ) as NeuralEngineId[];
    const results = await Promise.all(
      neuralIds.map(async id => {
        try {
          return {id, installed: await getEngine(id).isInstalled()};
        } catch (err) {
          console.warn(`[TTSStore] ${id} isInstalled check failed:`, err);
          return {id, installed: false};
        }
      }),
    );
    runInAction(() => {
      for (const {id, installed} of results) {
        this.setDownloadState(id, installed ? 'ready' : 'not_installed');
      }
      // Reconcile persisted currentVoice: if the engine's model files
      // were deleted (app restore, manual cleanup) or the engine layout
      // changed (e.g. Kokoro FP16 → FP32 migration), clear the voice so
      // play/stream paths don't crash trying to init a missing engine.
      // Stash the voice id first so it can be restored after re-download
      // — otherwise users lose their selection across the forced upgrade.
      if (
        this.currentVoice != null &&
        this.currentVoice.engine !== 'system' &&
        this.getDownloadState(this.currentVoice.engine as NeuralEngineId) !==
          'ready'
      ) {
        const engineId = this.currentVoice.engine as NeuralEngineId;
        this.pendingVoiceRestore[engineId] = this.currentVoice.id;
        this.currentVoice = null;
      }
      if (this.currentVoice == null) {
        this.resolveSystemVoice().then(sysVoice => {
          if (sysVoice && !this.currentVoice) {
            runInAction(() => {
              this.currentVoice = sysVoice;
            });
          }
        });
      }
    });

    this.appStateSubscription = AppState.addEventListener(
      'change',
      this.handleAppStateChange,
    );

    this.sessionReactionDispose = reaction(
      () => chatSessionStore.activeSessionId,
      () => {
        this.stop('session_change');
      },
    );

    reaction(
      () => {
        const voice = this.currentVoice;
        return voice &&
          voice.engine !== 'system' &&
          this.getDownloadState(voice.engine) === 'ready'
          ? `${voice.engine}:${voice.id}`
          : null;
      },
      key => {
        if (key && this.currentVoice) {
          ensureVoiceFile(this.currentVoice);
        }
      },
      {fireImmediately: true},
    );
  }

  private handleAppStateChange = (nextAppState: AppStateStatus) => {
    if (nextAppState === 'background') {
      // Stop in-flight audio AND release the active engine's native
      // resources (200-450 MB depending on engine). Re-init is lazy on
      // the next play after foreground.
      // Only react to 'background' — 'inactive' fires for transient
      // interruptions (Control Center, incoming call sheet, notification
      // tap) that shouldn't tear down a 200+ MB engine.
      this.stop('background')
        .then(() => ttsRuntime.release())
        .catch(err => {
          console.warn('[TTSStore] background release failed:', err);
        });
    }
  };

  /** Whether the next assistant reply opens a speech stream. */
  get streamsReplies(): boolean {
    return (
      this.voiceOutputActive || (this.isTTSAvailable && this.autoSpeakEnabled)
    );
  }

  setVoiceOutputActive(
    active: boolean,
    {holdFirstChunk = false}: {holdFirstChunk?: boolean} = {},
  ) {
    this.voiceOutputActive = active;
    this.holdFirstChunk = active && holdFirstChunk;
  }

  setModelVoice(sink: ModelVoiceSink | null) {
    this.modelVoice = sink;
  }

  /**
   * True while a voice session has a model that speaks for itself. Only voice
   * mode asks: a chat that auto-speaks has no session to decide for, and the
   * debug switch hands every reply to the installed voice.
   */
  get usesModelVoice(): boolean {
    return (
      this.voiceOutputActive &&
      this.modelVoice !== null &&
      !this.forceTTSFallback
    );
  }

  isEngineOffered(id: EngineId): boolean {
    return id !== 'phonon' || this.phononSupported;
  }

  /**
   * Re-read the Phonon probe. When it says unsupported, a selected Phonon
   * voice is released and cleared; its model files stay on disk, because
   * deleting them would void the add-on's recorded load failure.
   */
  async refreshPhononSupport(): Promise<void> {
    let support: {supported: boolean; reason: string};
    try {
      support = await getPhononSupport();
    } catch {
      support = {supported: false, reason: 'error'};
    }
    runInAction(() => {
      this.phononSupported = support.supported;
    });
    if (support.supported) {
      return;
    }
    console.log(`[tts] phonon hidden: ${support.reason}`);
    if (this.currentVoice?.engine !== 'phonon') {
      return;
    }
    if (ttsRuntime.getActiveEngineId() === 'phonon') {
      await this.stop();
      await ttsRuntime.release();
    }
    runInAction(() => {
      if (this.currentVoice?.engine === 'phonon') {
        this.currentVoice = null;
      }
    });
  }

  private refreshAfterPhononFailure(): void {
    this.refreshPhononSupport().catch(err => {
      console.warn('[TTSStore] phonon support refresh failed:', err);
    });
  }

  private withPhononFailureHook(handle: StreamingHandle): StreamingHandle {
    return {
      appendText: chunk => handle.appendText(chunk),
      finalize: async () => {
        try {
          await handle.finalize();
        } catch (err) {
          this.refreshAfterPhononFailure();
          throw err;
        }
      },
      cancel: () => {
        const cancelled = handle.cancel();
        this.refreshAfterPhononFailure();
        return cancelled;
      },
    };
  }

  setAutoSpeak(on: boolean) {
    this.autoSpeakEnabled = on;
    if (!on) {
      // Turning auto-speak off frees the active neural engine's RAM
      // proactively — the user has signaled they don't want passive
      // playback. Re-init is lazy on the next preview / message replay.
      this.stop()
        .then(() => ttsRuntime.release())
        .catch(err => {
          console.warn('[TTSStore] release on auto-speak off failed:', err);
        });
    }
  }

  /**
   * Persist the user's explicit choice for the TTS availability gate.
   * `true` forces the gate open even on low-memory devices; `false` forces
   * it closed even on high-memory devices. Mirrors `setAutoSpeak(false)`'s
   * stop+release pattern when the gate transitions from open to closed,
   * to free engine RAM immediately. See architecture/tts.md §4a.5, I3, I6.
   */
  setUserTTSOverride(value: boolean): void {
    const wasAvailable = this.isTTSAvailable;
    this.userTTSOverride = value;
    if (wasAvailable && !value) {
      this.stop()
        .then(() => ttsRuntime.release())
        .catch(err => {
          console.warn('[TTSStore] release on TTS opt-out failed:', err);
        });
    }
  }

  setCurrentVoice(v: Voice | null) {
    this.currentVoice = v;
  }

  setSupertonicSteps(steps: SupertonicSteps) {
    this.supertonicSteps = steps;
  }

  /**
   * The sole explicit writer of `supertonicLanguage` (the language picker).
   * Takes effect on the next utterance; in-flight playback is not restarted.
   */
  setSupertonicLanguage(language: SupertonicLanguage) {
    this.supertonicLanguage = language;
  }

  /**
   * Force the TTS voice even on a model that speaks for itself. Takes effect
   * on the next voice-mode entry, which is where the capability is probed;
   * an utterance already in the player is not interrupted.
   */
  setForceTTSFallback(on: boolean) {
    this.forceTTSFallback = on;
  }

  /** The `lang` for the model's own voice; empty leaves it to the template. */
  setSpeechLanguage(language: string) {
    this.speechLanguage = language;
  }

  /**
   * Hear a model-voice reply as it is synthesized. Takes effect on the next
   * reply: a piece already handed to the player plays out either way.
   */
  setStreamSpeech(on: boolean) {
    this.streamSpeech = on;
  }

  /** Ask voice mode for a reply of one or two sentences. */
  setVoiceShortAnswers(on: boolean) {
    this.voiceShortAnswers = on;
  }

  /**
   * The policy for a reply the model's voice cannot say in time. Takes effect
   * on the next reply: a handoff is decided while one is being spoken.
   */
  setSlowSpeech(policy: 'wait' | 'system') {
    this.slowSpeech = policy;
  }

  /**
   * The speed/quality preset the speech flags currently spell, or `custom` when
   * a switch has been moved on its own. Derived rather than stored: two answers
   * to one question is how a setting ends up lying about the audio it gave.
   */
  get speechPreset(): SpeechPresetId | 'custom' {
    const handoff = this.slowSpeech === 'system';
    const found = Object.values(SPEECH_PRESETS).find(
      preset =>
        preset.stream === this.streamSpeech &&
        preset.handoff === handoff &&
        preset.jitterSeconds === this.speechJitterSeconds,
    );
    return found?.id ?? 'custom';
  }

  /**
   * Choose how long the listener waits for the first sound against how smoothly
   * the reply then goes. Takes effect on the next reply.
   */
  setSpeechPreset(preset: SpeechPresetId) {
    const chosen = SPEECH_PRESETS[preset];
    this.streamSpeech = chosen.stream;
    this.speechJitterSeconds = chosen.jitterSeconds;
    this.slowSpeech = chosen.handoff ? 'system' : 'wait';
  }

  /** Decode the utterance on its own KV sequence, keeping the chat's prefix. */
  setSpeechKeepCache(on: boolean) {
    this.speechKeepCache = on;
  }

  /** Voice a throwaway syllable when a voice session opens. */
  setSpeechPrewarm(on: boolean) {
    this.speechPrewarm = on;
  }

  /**
   * Let the device voice say the first sentence while the model is still
   * generating the reply. Takes effect on the next reply: the sentence is
   * chosen from the text as it arrives.
   */
  setSpeechFastStart(on: boolean) {
    this.speechFastStart = on;
  }

  /**
   * The silence that ends a spoken turn (ms). The next turn's mic opening is
   * what reads it, so a change lands on the sentence after the tap.
   */
  setVoiceEndpointMs(ms: number) {
    this.voiceEndpointMs = Math.min(Math.max(Math.round(ms), 300), 1500);
  }

  openSetupSheet() {
    this.isSetupSheetOpen = true;
    this.refreshFreeDisk();
  }

  /** Re-read free disk space. Called on sheet open so the UI can
   *  disable Install buttons for engines that won't fit. */
  async refreshFreeDisk() {
    try {
      const bytes = await DeviceInfo.getFreeDiskStorage('important');
      runInAction(() => {
        this.freeDiskBytes = bytes;
      });
    } catch (err) {
      console.warn('[TTSStore] refreshFreeDisk failed:', err);
    }
  }

  closeSetupSheet() {
    this.isSetupSheetOpen = false;
  }

  // --- Per-engine state helpers ----------------------------------------

  private setDownloadState(id: NeuralEngineId, state: NeuralDownloadState) {
    switch (id) {
      case 'supertonic':
        this.supertonicDownloadState = state;
        break;
      case 'kokoro':
        this.kokoroDownloadState = state;
        break;
      case 'kitten':
        this.kittenDownloadState = state;
        break;
      case 'phonon':
        this.phononDownloadState = state;
        break;
      default: {
        const unhandled: never = id;
        throw new Error(`[TTSStore] unknown engine ${String(unhandled)}`);
      }
    }
  }

  private setDownloadProgress(id: NeuralEngineId, progress: number) {
    switch (id) {
      case 'supertonic':
        this.supertonicDownloadProgress = progress;
        break;
      case 'kokoro':
        this.kokoroDownloadProgress = progress;
        break;
      case 'kitten':
        this.kittenDownloadProgress = progress;
        break;
      case 'phonon':
        this.phononDownloadProgress = progress;
        break;
      default: {
        const unhandled: never = id;
        throw new Error(`[TTSStore] unknown engine ${String(unhandled)}`);
      }
    }
  }

  private setDownloadError(id: NeuralEngineId, error: string | null) {
    switch (id) {
      case 'supertonic':
        this.supertonicDownloadError = error;
        break;
      case 'kokoro':
        this.kokoroDownloadError = error;
        break;
      case 'kitten':
        this.kittenDownloadError = error;
        break;
      case 'phonon':
        this.phononDownloadError = error;
        break;
      default: {
        const unhandled: never = id;
        throw new Error(`[TTSStore] unknown engine ${String(unhandled)}`);
      }
    }
  }

  getDownloadState(id: NeuralEngineId): NeuralDownloadState {
    switch (id) {
      case 'supertonic':
        return this.supertonicDownloadState;
      case 'kokoro':
        return this.kokoroDownloadState;
      case 'kitten':
        return this.kittenDownloadState;
      case 'phonon':
        return this.phononDownloadState;
      default: {
        const unhandled: never = id;
        throw new Error(`[TTSStore] unknown engine ${String(unhandled)}`);
      }
    }
  }

  /**
   * Stop any in-flight playback and reset state to idle.
   */
  async stop(by = 'other'): Promise<void> {
    const state = this.playbackState;
    const voice = this.currentVoice;
    vtrace('tts.stop', {by, mode: state.mode});
    runInAction(() => {
      this.playbackState = {mode: 'idle'};
      this.playbackPhase = 'idle';
    });
    this.streamStripper = null;
    this.streamPlaceholderEmitted = false;
    this.clearVoiceHold();
    // A model's utterance is not an engine's playback, so the engine stop
    // below cannot reach it, and a reply said outside a stream has no handle
    // to cancel. Harmless when nothing is speaking: the flag is cleared when
    // the next utterance starts.
    if (state.mode === 'playing') {
      this.modelVoice?.stop();
    }
    if (state.mode === 'streaming') {
      try {
        await state.handle.cancel();
      } catch (err) {
        console.warn('[TTSStore] streaming cancel failed:', err);
      }
      return;
    }
    if (voice) {
      try {
        await getEngine(voice.engine).stop();
      } catch (err) {
        console.warn('[TTSStore] stop failed:', err);
      }
    }
  }

  /**
   * The half-duplex gate a voice turn waits on before it listens again: the
   * whole reply has to have sounded, not merely the last piece the player was
   * told about. `stop()` publishing idle is not enough, and neither is the last
   * chunk handed over — the answer is what `pendingAudio` covers.
   *
   * Bounded, because a hand-off whose player never reports back would otherwise
   * leave the session deaf for the rest of it: after `VOICE_REPLY_AUDIO_WAIT_MS`
   * this gives up and says so, and the caller still holds the mic shut for the
   * capture settle on top of whatever it waited.
   */
  async waitReplyAudio(): Promise<'settled' | 'timeout'> {
    if (this.audioIsSettled) {
      return 'settled';
    }
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), VOICE_REPLY_AUDIO_WAIT_MS);
    });
    const outcome = await Promise.race([
      when(() => this.audioIsSettled).then(() => 'settled' as const),
      timeout,
    ]);
    clearTimeout(timer);
    vtrace('tts.audioWait', {
      outcome,
      ms: Date.now() - started,
      mode: this.playbackState.mode,
      pending: this.pendingAudio,
    });
    return outcome;
  }

  /**
   * Run one hand-off to a player with `pendingAudio` raised over it, so the
   * session reads as still speaking from the first sample of it to the callback
   * that says the last one has been heard — including the window after a `stop()`
   * has published idle and before the audio that replaces it has sounded.
   */
  private async countedAudio<T>(say: () => Promise<T>): Promise<T> {
    runInAction(() => {
      this.pendingAudio += 1;
    });
    try {
      return await say();
    } finally {
      runInAction(() => {
        this.pendingAudio = Math.max(0, this.pendingAudio - 1);
      });
    }
  }

  /**
   * Remember what is about to be said out loud, so a voice session can tell its
   * own reply coming back through the microphone apart from a new turn.
   */
  private noteSpoken(text: string): void {
    runInAction(() => {
      this.lastSpokenText = text;
      this.lastSpokenAt = Date.now();
    });
  }

  /**
   * What a finished reply is said as: its text with the reasoning taken out,
   * and a spoken marker in place of what was hidden.
   */
  private spokenReplyText(text: string, hadReasoning?: boolean): string {
    const {text: cleanText, hadNonEmptyThink} = ThinkingStripper.stripFinal(
      text,
      {hadReasoning},
    );
    return hadNonEmptyThink
      ? `${pickThinkingPlaceholder()} ${cleanText}`
      : cleanText;
  }

  /**
   * Speak `text` as a single utterance (replay path).
   */
  async play(
    messageId: string,
    text: string,
    opts?: {hadReasoning?: boolean; voiceOverride?: Voice},
  ): Promise<void> {
    if (!this.isTTSAvailable && !this.voiceOutputActive) {
      return;
    }
    const voice =
      opts?.voiceOverride ??
      this.currentVoice ??
      (await this.resolveSystemVoice());
    if (!voice) {
      return;
    }

    const spokenText = this.spokenReplyText(text, opts?.hadReasoning);
    // Counted from before the stop: `stop()` publishes idle, and between that and
    // the first sample of this utterance a voice session is not allowed to listen.
    await this.countedAudio(async () => {
      this.noteSpoken(spokenText);
      await this.stop();

      const playing = runInAction(() => {
        this.playbackState = {mode: 'playing', messageId};
        this.playbackPhase = 'preparing';
        return this.playbackState;
      });

      try {
        await ensureVoiceFile(voice);
        if (this.playbackState !== playing) {
          return;
        }
        await this.trackPlaybackPhase(voice, () =>
          this.engineUtterance(voice, spokenText),
        );
      } catch (err) {
        console.warn('[TTSStore] play failed:', err);
        if (voice.engine === 'phonon') {
          this.refreshAfterPhononFailure();
        }
      } finally {
        runInAction(() => {
          if (this.playbackState === playing) {
            this.playbackState = {mode: 'idle'};
            this.playbackPhase = 'idle';
          }
        });
      }
    });
  }

  /**
   * Say a line the app wrote rather than the model — a turn it refused to keep.
   *
   * The device voice, not the one a reply would have used: that voice belongs to
   * the model whose answer was just refused, and it may be why there was nothing
   * worth hearing. Counted and awaited like any reply, so the microphone stays
   * shut until the notice has been heard. False when no voice can say it, which
   * leaves the caller to show it instead.
   */
  async sayNotice(text: string): Promise<boolean> {
    const voice = await this.resolveSystemVoice();
    if (!voice || !this.isTTSAvailable) {
      return false;
    }
    await this.play(`notice-${Date.now()}`, text, {voiceOverride: voice});
    return true;
  }

  /**
   * Run `utterance` while advancing `playbackPhase` from `'preparing'` to
   * `'speaking'` only when audio output actually starts (first call to
   * `neuralAudioPlayer.play`/`playNative`, or immediately before OS speech).
   */
  private async trackPlaybackPhase(
    voice: Voice,
    utterance: () => Promise<void>,
  ): Promise<void> {
    if (voice.engine === 'system') {
      runInAction(() => {
        if (this.playbackPhase === 'preparing') {
          this.playbackPhase = 'speaking';
        }
      });
      await utterance();
      return;
    }

    const player = neuralAudioPlayer as
      | (typeof neuralAudioPlayer & Record<string, any>)
      | undefined;
    const savedPlay = player?.play;
    const savedPlayNative = player?.playNative;
    const markSpeaking = () => {
      runInAction(() => {
        if (this.playbackPhase === 'preparing') {
          this.playbackPhase = 'speaking';
        }
      });
    };

    if (player && typeof savedPlay === 'function') {
      player.play = async (
        ...args: Parameters<typeof neuralAudioPlayer.play>
      ) => {
        markSpeaking();
        return savedPlay.apply(player, args);
      };
    }
    if (player && typeof savedPlayNative === 'function') {
      player.playNative = async (
        ...args: Parameters<typeof neuralAudioPlayer.playNative>
      ) => {
        markSpeaking();
        return savedPlayNative.apply(player, args);
      };
    }

    try {
      await utterance();
    } finally {
      if (player && savedPlay) {
        player.play = savedPlay;
      }
      if (player && savedPlayNative) {
        player.playNative = savedPlayNative;
      }
    }
  }

  /**
   * Hand one finished text to `voice`'s engine and wait for it to be said.
   *
   * `play` wraps the store's playback state around this; the fast start calls it
   * on its own, because a sentence said while the rest of the reply is still
   * arriving is not a playback of its own — the stream owns that state, and a
   * sentence must not cancel the reply it belongs to.
   */
  private async engineUtterance(voice: Voice, text: string): Promise<void> {
    const engine = getEngine(voice.engine);
    if (voice.engine === 'supertonic') {
      await (engine as SupertonicEngine).play(text, voice, {
        language: this.supertonicLanguage,
        inferenceSteps: this.supertonicSteps,
      });
      return;
    }
    await engine.play(text, voice);
  }

  /**
   * Audition path — speak `TTS_PREVIEW_SAMPLE` with `voice` and route
   * through the store so it interacts cleanly with any in-flight stream
   * or replay (no overlapping audio, no engine-swap races).
   *
   * Skips the thinking-stripper entirely — preview text is fixed and
   * known clean.
   *
   * messageId is engine-qualified (`preview:<engine>:<voiceId>`) so
   * `isPreviewingVoice` can't match another engine's voice with the same id.
   */
  async preview(voice: Voice): Promise<void> {
    if (!this.isTTSAvailable) {
      return;
    }
    const messageId = previewMessageId(voice);
    await this.countedAudio(async () => {
      await this.stop();
      const playing = runInAction(() => {
        this.playbackState = {mode: 'playing', messageId};
        this.playbackPhase = 'preparing';
        return this.playbackState;
      });
      try {
        await ensureVoiceFile(voice);
        if (this.playbackState !== playing) {
          return;
        }
        await this.trackPlaybackPhase(voice, () =>
          this.engineUtterance(voice, TTS_PREVIEW_SAMPLE),
        );
      } catch (err) {
        console.warn('[TTSStore] preview failed:', err);
        if (voice.engine === 'phonon') {
          this.refreshAfterPhononFailure();
        }
      } finally {
        runInAction(() => {
          if (this.playbackState === playing) {
            this.playbackState = {mode: 'idle'};
            this.playbackPhase = 'idle';
          }
        });
      }
    });
  }

  /**
   * `true` when a preview for `voice` is currently in flight. Components
   * use this to swap their play icon for stop while the engine loads
   * and speaks (Kokoro warm-up is ~4s — without this the user has no
   * feedback that their tap registered).
   */
  isPreviewingVoice(voice: Voice): boolean {
    return (
      this.playbackState.mode === 'playing' &&
      this.playbackState.messageId === previewMessageId(voice)
    );
  }

  /** First token / message creation. Opens a streaming session. */
  onAssistantMessageStart(messageId: string): void {
    if (!this.streamsReplies || messageId === this.lastSpokenMessageId) {
      return;
    }
    const sink = this.usesModelVoice ? this.modelVoice : null;
    if (sink == null && this.currentVoice == null) {
      if (this.systemVoice) {
        this.currentVoice = this.systemVoice;
      } else {
        this.resolveSystemVoice().then(sysVoice => {
          if (sysVoice && !this.currentVoice) {
            runInAction(() => {
              this.currentVoice = sysVoice;
            });
          }
        });
        return;
      }
    }
    // Stop ANY prior playback before opening the new session. The stop
    // promise is passed to the streaming handle so it waits for the old
    // `Speech.stop()` to complete before starting synthesis — prevents
    // the old stop flag from killing the new stream's first sentence.
    const stopDone = this.stop('new_stream').catch(err => {
      console.warn('[TTSStore] stop before new stream failed:', err);
    });

    this.lastSpokenMessageId = messageId;
    this.streamStripper = new ThinkingStripper();
    this.streamPlaceholderEmitted = false;
    const voiceOpts = this.openVoiceStream(messageId);
    if (sink) {
      // The model needs the whole reply before it can make a single sample,
      // so this stream only accumulates; it speaks when the reply finishes.
      const handle = this.modelVoiceHandle(sink, messageId);
      runInAction(() => {
        this.playbackState = {mode: 'streaming', messageId, handle};
      });
      vtrace('tts.open', {model: true});
      return;
    }

    const voice = this.currentVoice!;
    const voiceReady = stopDone
      .then(() => ensureVoiceFile(voice))
      .then(() => undefined);
    const engine = getEngine(voice.engine);
    let engineHandle: StreamingHandle;
    if (voice.engine === 'supertonic') {
      engineHandle = (engine as SupertonicEngine).playStreaming(
        voice,
        voiceReady,
        {
          ...voiceOpts,
          language: this.supertonicLanguage,
          inferenceSteps: this.supertonicSteps,
        },
      );
    } else if (voiceOpts) {
      engineHandle = engine.playStreaming(voice, voiceReady, voiceOpts);
    } else {
      engineHandle = engine.playStreaming(voice, voiceReady);
    }
    const handle =
      voice.engine === 'phonon'
        ? this.withPhononFailureHook(engineHandle)
        : engineHandle;
    runInAction(() => {
      this.playbackState = {mode: 'streaming', messageId, handle};
    });
    vtrace('tts.open', {voice: !!voiceOpts, engine: voice.engine});
  }

  private openVoiceStream(messageId: string): StreamOptions | undefined {
    if (!this.voiceOutputActive) {
      this.voiceStream = null;
      return undefined;
    }
    this.voiceSpeechStarted = null;
    this.voiceStreamFailed = null;
    this.speechReason = null;
    const stream: VoiceStream = {
      messageId,
      held: this.holdFirstChunk ? [] : null,
      holdTimer: null,
      chars: 0,
    };
    if (stream.held) {
      stream.holdTimer = setTimeout(
        () => this.releaseHeldVoiceText(messageId),
        VOICE_FIRST_CHUNK_HOLD_MS,
      );
    }
    this.voiceStream = stream;
    return {
      firstChunk: 'clause',
      onProgress: event => this.onVoiceProgress(messageId, event),
    };
  }

  /**
   * The voice a reply the model would not say is said with: the installed one,
   * else the OS one, else none.
   */
  private async fallbackVoice(): Promise<Voice | null> {
    return this.currentVoice ?? (await this.resolveSystemVoice());
  }

  /**
   * Say the first sentence of a reply while the rest of it is still being
   * generated, and report what was actually handed over.
   *
   * The model cannot do this: one context serves one thing at a time, so a
   * sample cannot be asked for before the text generation ends. The device voice
   * is a separate pipeline and can, which is the whole of the wait this saves.
   * It resolves its own voice asynchronously, because `appendText` may not wait.
   */
  private async sayFirstSentence(
    messageId: string,
    sentence: string,
    onVoice: (voice: Voice | null) => void,
  ): Promise<string> {
    const voice = await this.fallbackVoice();
    onVoice(voice);
    if (!voice || !this.isTTSAvailable) {
      // Nothing to say it with: the reply keeps its single voice and the model
      // says all of it, which is the old behaviour rather than a failure.
      logPerf('speech.faststart', {
        said: 0,
        left: sentence.length,
        why: 'no-voice',
      });
      return '';
    }
    if (this.playbackState.mode !== 'streaming') {
      return '';
    }
    runInAction(() => {
      this.voiceSpeechStarted = messageId;
    });
    // Marked as it is handed to the engine: the device voice reports no start of
    // its own, and what is being measured is the order of the two voices, not the
    // engine's own few tens of milliseconds.
    markTurn('firstSound');
    const started = Date.now();
    this.noteSpoken(sentence);
    // Counted on its own: this sentence belongs to a reply the store is still
    // streaming, and the model's own audio may not start before it is heard.
    const ok = await this.countedAudio(() =>
      this.engineUtterance(voice, sentence),
    )
      .then(() => true)
      .catch(err => {
        console.warn('[TTSStore] fast start failed:', err);
        return false;
      });
    logPerf('speech.faststart', {
      ms: Date.now() - started,
      chars: sentence.length,
      engine: voice.engine,
      said: ok ? sentence.length : 0,
    });
    // An engine that threw halfway is not counted as having said it: the reply
    // goes to the model whole. Being heard twice is the smaller wrong than a
    // sentence nobody hears.
    return ok ? sentence : '';
  }

  /**
   * The streaming session of a model that speaks for itself. It has the same
   * contract as an engine's handle, because everything around a handle — the
   * stripper, the hold, the UI's "speaking" state, `stop()` for a barge-in —
   * already means exactly the right thing here. Only `finalize` differs: the
   * text arrives whole rather than already having been spoken as it came —
   * unless the fast start has already said its first sentence out loud.
   */
  private modelVoiceHandle(
    sink: ModelVoiceSink,
    messageId: string,
  ): StreamingHandle {
    let text = '';
    let cancelled = false;
    /** The sentence the device voice has said, and the voice it used. */
    let ahead = '';
    let aheadVoice: Voice | null = null;
    let aheadPlaying: Promise<void> | null = null;
    return {
      appendText: chunk => {
        text += chunk;
        if (aheadPlaying || !this.speechFastStart) {
          return;
        }
        const first = firstSpokenSentence(text);
        if (!first) {
          return;
        }
        aheadPlaying = this.sayFirstSentence(messageId, first, voice => {
          aheadVoice = voice;
        }).then(said => {
          ahead = said;
        });
      },
      finalize: async () => {
        if (cancelled || text.trim().length === 0) {
          return;
        }
        this.noteSpoken(text);
        if (aheadPlaying) {
          // One voice at a time: the device sentence has to be heard before the
          // model's own audio starts, or the reply is heard twice at once.
          await aheadPlaying;
          if (cancelled) {
            return;
          }
        }
        const rest = text.slice(ahead.length).trim();
        if (!rest) {
          // The fast start said the whole reply. The model has nothing left.
          return;
        }
        // Counted, because the stream's own state is released the moment this
        // resolves while the last piece of audio it played is still in the air.
        const report = await this.countedAudio(() =>
          sink.speak(rest, () => {
            if (this.voiceStream?.messageId === messageId) {
              runInAction(() => {
                this.voiceSpeechStarted = messageId;
              });
            }
          }),
        );
        if (cancelled) {
          return;
        }
        if (!report.keepModelVoice) {
          runInAction(() => {
            this.modelVoice = null;
          });
        }
        if (report.resumeText) {
          // The model's voice got partway through and fell behind. Its audio
          // has played; the device voice picks the sentence up where the ear
          // was left. Nothing here is a failure, so nothing is reported as one.
          await this.sayWithFallbackVoice(messageId, report.resumeText);
          return;
        }
        if (!report.spoken) {
          runInAction(() => {
            this.speechReason = speechReasonOf(report);
          });
          await this.sayWithFallbackVoice(messageId, rest);
        }
      },
      cancel: async () => {
        cancelled = true;
        if (aheadVoice) {
          // The device voice is not reachable through the sink, and the stream's
          // own state belongs to the reply, not to this one sentence.
          await getEngine(aheadVoice.engine)
            .stop()
            .catch(err => {
              console.warn('[TTSStore] fast start stop failed:', err);
            });
        }
        sink.stop();
      },
    };
  }

  /** The default voice of the system engine, or null when it has none. */
  private async resolveSystemVoice(): Promise<Voice | null> {
    if (this.systemVoice !== undefined) {
      return this.systemVoice;
    }
    const voices = await getEngine('system')
      .getVoices()
      .catch(err => {
        console.warn('[TTSStore] system voice lookup failed:', err);
        return [] as Voice[];
      });
    const voice = voices[0] ?? null;
    runInAction(() => {
      this.systemVoice = voice;
    });
    return voice;
  }

  /**
   * A reply the model's voice would not say: the installed voice, else the OS
   * one, else nobody — and only then is the failure shown. Voice mode is
   * allowed to open with no TTS voice chosen, so "nothing configured" is a
   * state to speak through, not a reason for silence.
   */
  private async sayWithFallbackVoice(messageId: string, text: string) {
    const voice = await this.fallbackVoice();
    logPerf('speech.fallback', {
      engine: voice?.engine ?? 'none',
      id: voice?.id ?? '-',
      reason: this.speechReason || '-',
    });
    if (voice && this.isTTSAvailable) {
      await this.play(messageId, text, {voiceOverride: voice});
      return;
    }
    runInAction(() => {
      this.voiceStreamFailed = messageId;
    });
  }

  private onVoiceProgress(messageId: string, event: StreamProgressEvent) {
    vtrace('tts.chunk', {
      i: event.chunkIndex,
      chars: event.chunkText.length,
      current: this.voiceStream?.messageId === messageId,
    });
    if (this.voiceStream?.messageId === messageId) {
      this.voiceSpeechStarted = messageId;
    }
  }

  private appendReplyText(handle: StreamingHandle, text: string) {
    if (this.voiceStream) {
      this.voiceStream.chars += text.length;
    }
    const held = this.voiceStream?.held;
    if (held) {
      held.push(text);
    } else {
      handle.appendText(text);
    }
  }

  private appendPlaceholder(handle: StreamingHandle) {
    this.streamPlaceholderEmitted = true;
    this.appendReplyText(handle, `${pickThinkingPlaceholder()} `);
  }

  private releaseHeldVoiceText(messageId: string) {
    const stream = this.voiceStream;
    const state = this.playbackState;
    if (stream?.messageId !== messageId || !stream.held) {
      return;
    }
    this.clearVoiceHold();
    const held = stream.held;
    stream.held = null;
    vtrace('tts.unhold', {parts: held.length});
    if (state.mode !== 'streaming' || state.messageId !== messageId) {
      return;
    }
    for (const text of held) {
      state.handle.appendText(text);
    }
  }

  private clearVoiceHold() {
    const stream = this.voiceStream;
    if (stream?.holdTimer) {
      clearTimeout(stream.holdTimer);
      stream.holdTimer = null;
    }
  }

  /** Delta chunk from the LLM stream. */
  onAssistantMessageChunk(
    messageId: string,
    chunkText: string,
    reasoningDelta?: string,
  ) {
    const state = this.playbackState;
    if (state.mode !== 'streaming' || state.messageId !== messageId) {
      return;
    }
    const stripper = this.streamStripper;
    if (stripper == null) {
      this.appendReplyText(state.handle, chunkText);
      return;
    }
    if (reasoningDelta) {
      stripper.noteReasoning(reasoningDelta);
    }
    const cleaned = stripper.feed(chunkText);
    if (
      stripper.hadNonEmptyThink() &&
      !this.streamPlaceholderEmitted &&
      cleaned.length === 0
    ) {
      this.appendPlaceholder(state.handle);
      return;
    }
    if (cleaned.length > 0) {
      if (stripper.hadNonEmptyThink() && !this.streamPlaceholderEmitted) {
        this.appendPlaceholder(state.handle);
      }
      this.appendReplyText(state.handle, cleaned);
    }
  }

  /** Final completion — flushes streaming or falls back to replay. */
  onAssistantMessageComplete(
    messageId: string,
    text: string,
    opts?: {hadReasoning?: boolean},
  ) {
    const state = this.playbackState;
    if (state.mode === 'streaming' && state.messageId === messageId) {
      // Recorded here rather than where the sink is opened: the text the ear will
      // hear is only finished now, and the flush below can still add to it.
      this.noteSpoken(this.spokenReplyText(text, opts?.hadReasoning));
      const stripper = this.streamStripper;
      if (stripper != null) {
        const leftover = stripper.flush();
        if (leftover.length > 0) {
          if (stripper.hadNonEmptyThink() && !this.streamPlaceholderEmitted) {
            this.appendPlaceholder(state.handle);
          }
          this.appendReplyText(state.handle, leftover);
        }
      }
      if (this.voiceStream) {
        this.releaseHeldVoiceText(this.voiceStream.messageId);
      }
      const isVoiceReply = this.voiceStream?.messageId === messageId;
      vtrace('tts.finalize', {
        voice: isVoiceReply,
        chars: this.voiceStream?.chars,
      });
      state.handle
        .finalize()
        .catch(err => {
          console.warn('[TTSStore] finalize failed:', err);
          vtrace('tts.finalize.fail', {err: String(err)});
          if (isVoiceReply) {
            runInAction(() => {
              this.voiceStreamFailed = messageId;
              this.speechReason = shortReason(err);
            });
          }
        })
        .finally(() => {
          runInAction(() => {
            const owns =
              this.playbackState.mode === 'streaming' &&
              this.playbackState.messageId === messageId;
            vtrace('tts.finalized', {owns});
            if (owns) {
              this.playbackState = {mode: 'idle'};
              // Only reset stripper if this message still owns it —
              // a new message may have already set its own stripper.
              this.streamStripper = null;
              this.streamPlaceholderEmitted = false;
            }
          });
        });
      return;
    }

    const sink = this.usesModelVoice ? this.modelVoice : null;
    if (!this.streamsReplies || messageId === this.lastSpokenMessageId) {
      return;
    }
    this.lastSpokenMessageId = messageId;
    if (sink) {
      const handle = this.modelVoiceHandle(sink, messageId);
      handle.appendText(this.spokenReplyText(text, opts?.hadReasoning));
      // Recorded as playback, not as a stream: the reply is one utterance the
      // session waits out before it listens again.
      const playing = runInAction(() => {
        this.playbackState = {mode: 'playing', messageId};
        return this.playbackState;
      });
      handle
        .finalize()
        .catch(err => {
          console.warn('[TTSStore] model reply failed:', err);
          runInAction(() => {
            this.voiceStreamFailed = messageId;
            this.speechReason = shortReason(err);
          });
        })
        .finally(() => {
          runInAction(() => {
            if (this.playbackState === playing) {
              this.playbackState = {mode: 'idle'};
            }
          });
        });
      return;
    }
    this.play(messageId, text, {hadReasoning: opts?.hadReasoning}).catch(() => {
      // play() already logs and recovers; swallow to satisfy no-floating-promises.
    });
  }

  // --- Per-engine download actions --------------------------------------

  private static readonly ENGINE_ESTIMATED_BYTES: Record<
    NeuralEngineId,
    number
  > = {
    supertonic: SUPERTONIC_MODEL_ESTIMATED_BYTES,
    kokoro: KOKORO_MODEL_ESTIMATED_BYTES,
    kitten: KITTEN_MODEL_ESTIMATED_BYTES,
    phonon: PHONON_MODEL_ESTIMATED_BYTES,
  };

  private async downloadNeuralEngine(id: NeuralEngineId): Promise<void> {
    if (this.getDownloadState(id) === 'downloading') {
      return;
    }
    // Set downloading immediately so concurrent calls are blocked.
    runInAction(() => {
      this.setDownloadState(id, 'downloading');
      this.setDownloadProgress(id, 0);
      this.setDownloadError(id, null);
    });

    const engine = getNeuralEngine(id);

    // Reclaim engine-specific legacy files BEFORE the disk-space preflight,
    // so a borderline device upgrading from an older engine layout (e.g.
    // Kokoro FP16 → FP32) is not blocked by space the migration is about to
    // free. Idempotent; safe when there is nothing to reclaim.
    try {
      await engine.reclaimLegacySpace?.();
    } catch (err) {
      console.warn(`[TTSStore] ${id} legacy reclaim failed:`, err);
    }

    // Safety-net disk-space check. The UI already disables the Install
    // button when `freeDiskBytes` is too low, so this is a last resort
    // guard for race conditions (space changed between sheet open and tap).
    const estimatedBytes = TTSStore.ENGINE_ESTIMATED_BYTES[id];
    const requiredBytes = Math.ceil(estimatedBytes * 1.2);
    try {
      const freeBytes = await DeviceInfo.getFreeDiskStorage('important');
      if (freeBytes < requiredBytes) {
        runInAction(() => {
          this.setDownloadState(id, 'not_installed');
          this.freeDiskBytes = freeBytes;
        });
        return;
      }
    } catch (err) {
      console.warn('[TTSStore] disk-space preflight failed:', err);
    }
    try {
      await engine.downloadModel(progress => {
        runInAction(() => {
          this.setDownloadProgress(id, progress);
        });
      });
      // Auto-select a voice when none is set — so play and auto-speak work
      // immediately after install. If a previous selection for this engine
      // was stashed during init() (e.g. forced re-download after a model
      // layout migration), restore it when still valid; otherwise fall
      // back to the first voice.
      const voices = await engine.getVoices();
      runInAction(() => {
        this.setDownloadState(id, 'ready');
        this.setDownloadProgress(id, 1);
        if (this.currentVoice == null && voices.length > 0) {
          const pendingId = this.pendingVoiceRestore[id];
          const restored =
            pendingId != null ? voices.find(v => v.id === pendingId) : null;
          this.currentVoice = restored ?? voices[0]!;
        }
        delete this.pendingVoiceRestore[id];
      });
    } catch (err) {
      console.warn(`[TTSStore] ${id} download failed:`, err);
      const message = err instanceof Error ? err.message : String(err);
      runInAction(() => {
        this.setDownloadState(id, 'error');
        this.setDownloadError(id, message);
      });
    }
  }

  private async deleteNeuralEngine(id: NeuralEngineId): Promise<void> {
    // Defensive: refuse to delete while a download is writing into the
    // same directory. The UI never offers delete in this state, but the
    // store API is public — guard anyway. Mirrors `downloadNeuralEngine`'s
    // own early-return on duplicate downloads.
    if (this.getDownloadState(id) === 'downloading') {
      return;
    }
    const engine = getNeuralEngine(id);
    // If this engine is currently active, stop in-flight audio AND
    // release the native resources BEFORE unlinking files. Skipping
    // either step risks a native crash from the engine touching files
    // that have just been removed under it.
    if (ttsRuntime.getActiveEngineId() === id) {
      await this.stop();
      await ttsRuntime.release();
    }
    try {
      await engine.deleteModel();
    } catch (err) {
      console.warn(`[TTSStore] ${id} delete failed:`, err);
    }
    runInAction(() => {
      this.setDownloadState(id, 'not_installed');
      this.setDownloadProgress(id, 0);
      this.setDownloadError(id, null);
      if (this.currentVoice?.engine === id) {
        this.currentVoice = null;
      }
    });
  }

  async downloadSupertonic(): Promise<void> {
    return this.downloadNeuralEngine('supertonic');
  }

  async downloadKokoro(): Promise<void> {
    return this.downloadNeuralEngine('kokoro');
  }

  async downloadKitten(): Promise<void> {
    return this.downloadNeuralEngine('kitten');
  }

  async downloadPhonon(): Promise<void> {
    return this.downloadNeuralEngine('phonon');
  }

  /** Retry a failed Supertonic download (preserved for API compat). */
  async retryDownload(): Promise<void> {
    return this.downloadNeuralEngine('supertonic');
  }

  async retryKokoroDownload(): Promise<void> {
    return this.downloadNeuralEngine('kokoro');
  }

  async retryKittenDownload(): Promise<void> {
    return this.downloadNeuralEngine('kitten');
  }

  async retryPhononDownload(): Promise<void> {
    return this.downloadNeuralEngine('phonon');
  }

  async deleteSupertonic(): Promise<void> {
    return this.deleteNeuralEngine('supertonic');
  }

  async deleteKokoro(): Promise<void> {
    return this.deleteNeuralEngine('kokoro');
  }

  async deleteKitten(): Promise<void> {
    return this.deleteNeuralEngine('kitten');
  }

  async deletePhonon(): Promise<void> {
    return this.deleteNeuralEngine('phonon');
  }

  /**
   * Select the first available voice for the given neural engine and make it
   * `currentVoice`. Call this before `play()` when you want to preview a
   * specific installed engine (e.g. from the Voice Studio preview button),
   * rather than relying on whatever voice was last active.
   */
  async selectEngineVoice(id: NeuralEngineId): Promise<void> {
    const engine = getNeuralEngine(id);
    try {
      const voices = await engine.getVoices();
      if (voices.length > 0) {
        this.setCurrentVoice(voices[0]!);
      }
    } catch (err) {
      console.warn(`[TTSStore] selectEngineVoice(${id}) failed:`, err);
    }
  }

  /**
   * Return all voices for a given engine. Used by the Voice Studio speaker
   * picker to populate the voice list without reaching into the engine layer
   * directly from a screen.
   */
  async getVoicesForEngine(id: NeuralEngineId): Promise<Voice[]> {
    try {
      return await getNeuralEngine(id).getVoices();
    } catch {
      return [];
    }
  }

  /**
   * Synthesize `text` with `currentVoice` and write a WAV file inside
   * `CachesDirectoryPath/voice-exports` (covered by FileProvider for Android
   * Share) and copy it into the public Downloads folder on Android via
   * MediaStore. Returns paths for sharing and user confirmation.
   */
  async renderToWavFile(text: string): Promise<{
    cachePath: string;
    fileName: string;
    downloadsPath: string | null;
  }> {
    if (!this.isTTSAvailable || !this.currentVoice) {
      throw new Error('TTS mavjud emas yoki ovoz tanlanmagan');
    }
    if (this.currentVoice.engine === 'system') {
      throw new Error(
        "Tizim ovozini WAV faylga saqlab bo'lmaydi. Kokoro, Supertonic yoki Kitten modelini tanlang.",
      );
    }

    const RNFS: typeof import('@dr.pogodin/react-native-fs') = require('@dr.pogodin/react-native-fs');
    const baseDir = RNFS.CachesDirectoryPath || RNFS.DocumentDirectoryPath;
    const exportDir = `${baseDir}/voice-exports`;
    await RNFS.mkdir(exportDir);

    const chunks: Float32Array[] = [];
    let sampleRate = 24000;
    const origPlay = neuralAudioPlayer.play.bind(neuralAudioPlayer);
    neuralAudioPlayer.play = async (audioBuffer: {
      samples: Float32Array;
      sampleRate: number;
    }) => {
      if (audioBuffer?.samples?.length) {
        chunks.push(new Float32Array(audioBuffer.samples));
        sampleRate = audioBuffer.sampleRate || sampleRate;
      }
    };

    try {
      await this.play(`export-${Date.now()}`, text);
    } finally {
      neuralAudioPlayer.play = origPlay;
    }

    const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
    if (totalLen === 0) {
      throw new Error('Audio sintez qilinmadi');
    }

    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    const wavBytes = float32PcmToWav(merged, sampleRate);
    const fileName = `pocketpal-tts-${Date.now()}.wav`;
    const cachePath = `${exportDir}/${fileName}`;
    await RNFS.writeFile(cachePath, fromByteArray(wavBytes), 'base64');

    let downloadsPath: string | null = null;
    if (Platform.OS === 'android') {
      try {
        const apiServer = NativeModules.ApiServerModule;
        if (apiServer?.saveFileToDownloads) {
          downloadsPath = await apiServer.saveFileToDownloads(
            cachePath,
            fileName,
            'audio/wav',
          );
        }
      } catch (err) {
        console.warn('[TTSStore] saveFileToDownloads failed:', err);
      }
    }

    return {cachePath, fileName, downloadsPath};
  }
}

export const ttsStore = new TTSStore();
