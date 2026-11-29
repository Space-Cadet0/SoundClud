import { describe, expect, it, vi } from 'vitest';
import {
  HEOS_SEEK_DEBOUNCE_MS,
  PROTOCOL_VERSION,
  parseClientWsCommand,
  parseOutputDevice,
  parsePlaybackTelemetry,
  parseServerWsEvent,
  type OutputDevice,
  type PlaybackTelemetry,
} from '@soundclud/protocol';
import {
  formatUiStatus,
  installMsePrototypeHooks,
  MaestroVirtualizerController,
  SoundCloudSessionObserver,
  SoundCloudTrackCatalog,
  type ExtensionUiSnapshot,
  type MainToIsolatedMessage,
  type MinimalKeyValueStorage,
  type NativeMediaBridge,
} from '@soundclud/extension';

class InMemoryStorage implements MinimalKeyValueStorage {
  private readonly map = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

function makeHeosOutput(supportsNativeDrmHandoff: boolean): OutputDevice {
  return {
    id: 'heos_0123456789abcdef',
    kind: 'heos_upnp',
    name: 'Synthetic HEOS Amp',
    model: 'Synthetic Model N',
    transport: 'heos_lan_wav',
    isRecommendedDefault: true,
    isAvailable: true,
    standbyState: 'on',
    capabilities: {
      bitPerfect: true,
      fixedGainDb: 0,
      targetSampleRateHz: 44100,
      targetBitDepth: 24,
      autoWakeFromStandby: true,
      displaysTrackMetadataOnDevice: true,
      seekDebounceMs: HEOS_SEEK_DEBOUNCE_MS,
      supportsHardwareVolume: true,
      supportsNativeDrmHandoff,
    },
  };
}

function makeDrmTrackPayload(trackId: string, title: string): Record<string, unknown> {
  return {
    id: Number(trackId),
    title,
    permalink_url: `https://soundcloud.com/synthetic-label/track-${trackId}`,
    full_duration: 213_000,
    duration: 213_000,
    user: { username: 'Synthetic Major Artist' },
    media: {
      transcodings: [
        {
          url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${trackId}/drm/stream/hls`,
          preset: 'aac_256k',
          duration: 213_000,
          snipped: false,
          quality: 'hq',
          format: {
            protocol: 'ctr-encrypted-hls',
            mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          },
        },
        {
          url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${trackId}/snip/stream/hls`,
          preset: 'mp3_1_0',
          duration: 30_000,
          snipped: true,
          quality: 'sq',
          format: {
            protocol: 'hls',
            mime_type: 'audio/mpeg',
          },
        },
      ],
    },
  };
}

function makeHqPlayablePayload(trackId: string, title: string): Record<string, unknown> {
  return {
    id: Number(trackId),
    title,
    permalink_url: `https://soundcloud.com/synthetic-indie/track-${trackId}`,
    full_duration: 240_000,
    duration: 240_000,
    user: { username: 'Synthetic Indie Artist' },
    media: {
      transcodings: [
        {
          url: `https://api-v2.soundcloud.com/media/soundcloud:tracks:${trackId}/hq/stream/hls`,
          preset: 'aac_256k',
          duration: 240_000,
          snipped: false,
          quality: 'hq',
          format: {
            protocol: 'encrypted-hls',
            mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          },
        },
      ],
    },
  };
}

describe('Native HEOS SoundCloud DRM Handoff — Protocol, Virtualizer & UI', () => {
  it('validates load_drm_track, drm_fallback_required, supportsNativeDrmHandoff, and heos-native-sc telemetry', () => {
    const parsedOut = parseOutputDevice(makeHeosOutput(true));
    expect(parsedOut.ok).toBe(true);
    if (parsedOut.ok) {
      expect(parsedOut.value.capabilities.supportsHardwareVolume).toBe(true);
      expect(parsedOut.value.capabilities.supportsNativeDrmHandoff).toBe(true);
    }

    const cmdRes = parseClientWsCommand({
      type: 'load_drm_track',
      commandSeq: 12,
      locatorId: 'loc-drm-1',
      track: {
        trackId: '300720690',
        permalinkUrl: 'https://soundcloud.com/synthetic-label/track-300720690',
        title: 'Synthetic DRM Song',
        artist: 'Synthetic Major Artist',
        durationMs: 213_000,
      },
      accountTier: 'go_plus',
      startPositionMs: 15_000,
      preferredOutputId: 'heos_0123456789abcdef',
    });
    expect(cmdRes.ok).toBe(true);
    if (cmdRes.ok && cmdRes.value.type === 'load_drm_track') {
      expect(cmdRes.value.track.trackId).toBe('300720690');
      expect(cmdRes.value.startPositionMs).toBe(15_000);
    }

    const evRes = parseServerWsEvent({
      type: 'drm_fallback_required',
      trackId: '300720690',
      locatorId: 'loc-drm-1',
      reason: 'SoundCloud not signed in on HEOS amplifier',
      commandSeq: 12,
    });
    expect(evRes.ok).toBe(true);

    const tel: PlaybackTelemetry = {
      protocolVersion: PROTOCOL_VERSION,
      serverSeq: 9,
      phase: 'playing',
      activeOutputId: 'heos_0123456789abcdef',
      activeBackend: 'heos_upnp',
      volumeMode: 'bit_perfect',
      fixedGainDb: 0,
      sampleRateHz: 44100,
      bitDepth: 24,
      positionMs: 42_000,
      durationMs: 213_000,
      bufferedMs: 52_000,
      track: {
        trackId: '300720690',
        permalinkUrl: 'https://soundcloud.com/synthetic-label/track-300720690',
        title: 'Synthetic DRM Song',
        artist: 'Synthetic Major Artist',
        durationMs: 213_000,
      },
      streamInfo: {
        preset: 'heos_native_sc',
        quality: 'sq',
        protocol: 'heos-native-sc',
        bitrateKbps: 128,
        accountTier: 'go_plus',
        hlsRefreshCount: 0,
      },
      timestampMs: 1_700_000_000_000,
    };
    const parsedTel = parsePlaybackTelemetry(tel);
    expect(parsedTel.ok).toBe(true);

    const snapshot: ExtensionUiSnapshot = {
      handoffEnabled: true,
      connectionState: 'connected',
      activeEndpointBaseUrl: 'http://127.0.0.1:9876',
      activeReceiverId: 'rcv_test',
      activeReceiverName: 'SoundClud Receiver',
      activeOutputId: 'heos_0123456789abcdef',
      activeOutput: makeHeosOutput(true),
      seekDebounceMs: HEOS_SEEK_DEBOUNCE_MS,
      outputs: [],
      knownEndpoints: [],
      telemetry: tel,
      lastAckedCommandSeq: 12,
      accountTier: 'go_plus',
      drmFallback: null,
      lastError: null,
    };
    const ui = formatUiStatus(snapshot);
    expect(ui.pillLabel).toBe('Synthetic HEOS Amp • HEOS Cloud (DRM)');
    expect(ui.badgeText).toBe('HEOS');
    expect(ui.tone).toBe('active');
  });

  it('hands off CENC-only tracks remotely when supportsNativeDrmHandoff=true, recovers on drm_fallback_required, and returns to 0 dB HQ FLAC next track', () => {
    const kv = new InMemoryStorage();
    const sessionObserver = new SoundCloudSessionObserver(kv);
    sessionObserver.ingestUserOrSessionPayload(
      { apiClient: { id: 'sc_client_test_123' }, features: ['hq_audio'] },
      'https://api-v2.soundcloud.com/me',
    );
    sessionObserver.observeApiRequest(
      'https://api-v2.soundcloud.com/me?client_id=sc_client_test_123',
      {
        Authorization: 'OAuth synthetic_session_token',
      },
    );

    const catalog = new SoundCloudTrackCatalog();
    const outbound: MainToIsolatedMessage[] = [];
    const playElementSpy = vi.fn();
    const pauseElementSpy = vi.fn();
    const bridge: NativeMediaBridge = {
      pauseElement: pauseElementSpy,
      playElement: playElementSpy,
      getNativeCurrentTimeSeconds: () => 0,
      getNativePaused: () => true,
    };

    let currentHintPermalink = '/synthetic-label/track-300720690';
    const virtualizer = new MaestroVirtualizerController({
      catalog,
      sessionObserver,
      sendToIsolated: (msg) => outbound.push(msg),
      nativeBridge: bridge,
      resolveDomTrackHint: () => ({
        permalinkOrPath: currentHintPermalink,
        isPlayerBadge: true,
      }),
    });

    // Enable handoff on a HEOS output with supportsNativeDrmHandoff: true
    virtualizer.handleIsolatedMessage({
      type: 'sync_runtime_state',
      handoffEnabled: true,
      seekDebounceMs: HEOS_SEEK_DEBOUNCE_MS,
      connectionState: 'connected',
      activeOutput: makeHeosOutput(true),
      lastAckedCommandSeq: 0,
    });
    expect(virtualizer.isNativeDrmHandoffSupported()).toBe(true);

    catalog.ingestPayload(
      makeDrmTrackPayload('300720690', 'Every You Every Me'),
      'https://api-v2.soundcloud.com/tracks/300720690',
    );
    catalog.observeResolveAttemptUrl(
      'https://api-v2.soundcloud.com/media/soundcloud:tracks:300720690/drm/stream/hls',
    );

    // Must stay in 'remote' mode so MSE stays silent in Chrome!
    expect(virtualizer.getMode()).toBe('remote');
    expect(virtualizer.shouldVirtualizeSourceBuffer()).toBe(true);

    const mediaEl = new EventTarget();
    const playOutcome = virtualizer.interceptPlay(mediaEl, 'blob:https://soundcloud.com/drm-1');
    expect(playOutcome.handledRemotely).toBe(true);
    expect(pauseElementSpy).toHaveBeenCalledWith(mediaEl);

    const drmLoadMsg = outbound.find((m) => m.type === 'request_load_drm_track');
    expect(drmLoadMsg).toBeDefined();
    if (drmLoadMsg?.type === 'request_load_drm_track') {
      expect(drmLoadMsg.track.trackId).toBe('300720690');
      expect(drmLoadMsg.accountTier).toBe('go_plus');

      // Simulate runtime rejection (`drm_fallback_required`) -> seamlessly recovers locally!
      virtualizer.handleIsolatedMessage({
        type: 'drm_fallback_required',
        trackId: '300720690',
        locatorId: drmLoadMsg.locatorId,
        reason: 'Track unavailable in region',
        commandSeq: drmLoadMsg.commandSeq,
      });
    }

    expect(virtualizer.getMode()).toBe('drm_local_fallback');
    expect(playElementSpy).toHaveBeenCalledWith(mediaEl);
    expect(outbound.some((m) => m.type === 'drm_local_fallback_active')).toBe(true);

    // Next track in queue is non-DRM Go+ HQ -> automatically resumes 0 dB FLAC handoff!
    currentHintPermalink = '/synthetic-indie/track-900100';
    virtualizer.interceptMediaSourceReset(mediaEl, 'blob:https://soundcloud.com/hq-2');
    catalog.ingestPayload(
      makeHqPlayablePayload('900100', 'Indie Lossless Return'),
      'https://api-v2.soundcloud.com/tracks/900100',
    );
    catalog.observeResolveAttemptUrl(
      'https://api-v2.soundcloud.com/media/soundcloud:tracks:900100/hq/stream/hls',
    );

    const nextOutcome = virtualizer.interceptPlay(mediaEl, 'blob:https://soundcloud.com/hq-2');
    expect(nextOutcome.handledRemotely).toBe(true);
    expect(virtualizer.getMode()).toBe('remote');
    const hqLoadMsg = outbound.find((m) => m.type === 'request_load_track');
    expect(hqLoadMsg).toBeDefined();
    if (hqLoadMsg?.type === 'request_load_track') {
      expect(hqLoadMsg.locator.track.trackId).toBe('900100');
      expect(hqLoadMsg.locator.selected.preset).toBe('aac_256k');
    }

    virtualizer.dispose();
  });

  it('falls back immediately before MSE creation when supportsNativeDrmHandoff=false (unlinked HEOS or TOSLINK)', () => {
    const kv = new InMemoryStorage();
    const sessionObserver = new SoundCloudSessionObserver(kv);
    const catalog = new SoundCloudTrackCatalog();
    const outbound: MainToIsolatedMessage[] = [];

    const virtualizer = new MaestroVirtualizerController({
      catalog,
      sessionObserver,
      sendToIsolated: (msg) => outbound.push(msg),
    });

    virtualizer.handleIsolatedMessage({
      type: 'sync_runtime_state',
      handoffEnabled: true,
      seekDebounceMs: HEOS_SEEK_DEBOUNCE_MS,
      connectionState: 'connected',
      activeOutput: makeHeosOutput(false),
      lastAckedCommandSeq: 0,
    });
    expect(virtualizer.isNativeDrmHandoffSupported()).toBe(false);

    catalog.ingestPayload(
      makeDrmTrackPayload('445566', 'Unlinked Amp DRM Song'),
      'https://api-v2.soundcloud.com/tracks/445566',
    );
    catalog.observeResolveAttemptUrl(
      'https://api-v2.soundcloud.com/media/soundcloud:tracks:445566/drm/stream/hls',
    );

    expect(virtualizer.getMode()).toBe('drm_local_fallback');
    expect(virtualizer.shouldVirtualizeSourceBuffer()).toBe(false);
    expect(outbound.some((m) => m.type === 'drm_local_fallback_active')).toBe(true);
    expect(outbound.some((m) => m.type === 'request_load_drm_track')).toBe(false);

    virtualizer.dispose();
  });

  it('replays captured MSE init/media chunks into native SourceBuffer when drm_fallback_required arrives mid-probe', async () => {
    // Provide synthetic global MediaSource/SourceBuffer/URL.createObjectURL in Node test env
    const g = globalThis as unknown as Record<string, unknown>;
    const prevMS = g['MediaSource'];
    const prevSB = g['SourceBuffer'];
    const origCreateObjectURL = URL.createObjectURL;

    const nativeAppended: Uint8Array[] = [];
    class FakeSourceBuffer extends EventTarget {
      public updating = false;
      public mode: AppendMode = 'segments';
      public timestampOffset = 0;
      public appendWindowStart = 0;
      public appendWindowEnd = Number.POSITIVE_INFINITY;
      public get buffered(): TimeRanges {
        return {
          length: 0,
          start: () => 0,
          end: () => 0,
        };
      }
      public appendBuffer(data: BufferSource): void {
        const bytes =
          data instanceof ArrayBuffer
            ? new Uint8Array(data.slice(0))
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        nativeAppended.push(new Uint8Array(bytes));
        this.updating = true;
        queueMicrotask(() => {
          this.updating = false;
          this.dispatchEvent(new Event('updateend'));
        });
      }
      public remove(): void {}
      public abort(): void {}
    }

    class FakeMediaSource extends EventTarget {
      public readyState: ReadyState = 'open';
      public duration = Number.NaN;
      public addSourceBuffer(): SourceBuffer {
        return new FakeSourceBuffer() as unknown as SourceBuffer;
      }
      public removeSourceBuffer(): void {}
      public endOfStream(): void {}
    }

    g['SourceBuffer'] = FakeSourceBuffer;
    g['MediaSource'] = FakeMediaSource;
    let blobSeq = 0;
    URL.createObjectURL = (): string => `blob:https://soundcloud.com/fake-ms-${String(++blobSeq)}`;

    try {
      const kv = new InMemoryStorage();
      const sessionObserver = new SoundCloudSessionObserver(kv);
      const catalog = new SoundCloudTrackCatalog();
      const outbound: MainToIsolatedMessage[] = [];
      const playElementSpy = vi.fn();

      let virtualizer!: MaestroVirtualizerController;
      const mseRegistry = installMsePrototypeHooks({
        shouldVirtualizeSourceBuffer: () => virtualizer.shouldVirtualizeSourceBuffer(),
        shouldCaptureReplayableChunks: () => virtualizer.shouldCaptureMseReplayChunks(),
        getBufferedTimeRanges: () => virtualizer.getBufferedTimeRanges(),
        getDurationSeconds: (fb) => virtualizer.getDurationSeconds(fb),
      });

      virtualizer = new MaestroVirtualizerController({
        catalog,
        sessionObserver,
        sendToIsolated: (msg) => outbound.push(msg),
        nativeBridge: {
          pauseElement: () => {},
          playElement: playElementSpy,
          getNativeCurrentTimeSeconds: () => 0,
          getNativePaused: () => true,
          releaseMediaSourceForLocalFallback: (el) =>
            mseRegistry.releaseElementForLocalFallback(el),
          discardMseReplayBuffers: () => {
            mseRegistry.discardReplayBuffers();
          },
        },
        resolveDomTrackHint: () => ({
          permalinkOrPath: '/synthetic-label/track-255770587',
          isPlayerBadge: true,
        }),
      });

      virtualizer.handleIsolatedMessage({
        type: 'sync_runtime_state',
        handoffEnabled: true,
        seekDebounceMs: HEOS_SEEK_DEBOUNCE_MS,
        connectionState: 'connected',
        activeOutput: makeHeosOutput(true),
        lastAckedCommandSeq: 0,
      });

      catalog.ingestPayload(
        makeDrmTrackPayload('255770587', 'Mr. Self Destruct'),
        'https://api-v2.soundcloud.com/tracks/255770587',
      );

      // SoundCloud creates MediaSource + SourceBuffer and appends init (moov+pssh) & chunk 0
      const ms = new FakeMediaSource() as unknown as MediaSource;
      const blobUrl = URL.createObjectURL(ms);
      const mediaEl = new EventTarget();
      mseRegistry.bindElementMediaSource(mediaEl, blobUrl);
      virtualizer.interceptMediaSourceReset(mediaEl, blobUrl);

      const sb = ms.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
      const initSegment = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x70, 0x73, 0x73, 0x68]); // pssh
      const mediaChunk0 = new Uint8Array([0x6d, 0x6f, 0x6f, 0x66, 0x01, 0x02]); // moof

      sb.appendBuffer(initSegment);
      await Promise.resolve();
      const playRes = virtualizer.interceptPlay(mediaEl, blobUrl);
      expect(playRes.handledRemotely).toBe(true);
      sb.appendBuffer(mediaChunk0);
      await Promise.resolve();

      // While remote DRM probe is active, native SourceBuffer must still be untouched!
      expect(nativeAppended).toHaveLength(0);

      const drmReq = outbound.find((m) => m.type === 'request_load_drm_track');
      expect(drmReq).toBeDefined();
      if (drmReq?.type === 'request_load_drm_track') {
        virtualizer.handleIsolatedMessage({
          type: 'drm_fallback_required',
          trackId: '255770587',
          locatorId: drmReq.locatorId,
          reason: 'HEOS SoundCloud playback error: Unable to stream from SoundCloud',
          commandSeq: drmReq.commandSeq,
        });
      }

      // Wait for microtask-driven updateend chain to replay both chunks into native SourceBuffer
      await new Promise<void>((r) => setTimeout(r, 15));

      expect(virtualizer.getMode()).toBe('drm_local_fallback');
      expect(playElementSpy).toHaveBeenCalledWith(mediaEl);
      expect(nativeAppended).toHaveLength(2);
      expect(Array.from(nativeAppended[0] ?? [])).toEqual(Array.from(initSegment));
      expect(Array.from(nativeAppended[1] ?? [])).toEqual(Array.from(mediaChunk0));

      // Subsequent appends on the same SourceBuffer now bypass virtualization natively!
      const mediaChunk1 = new Uint8Array([0x6d, 0x64, 0x61, 0x74, 0x09]);
      sb.appendBuffer(mediaChunk1);
      await Promise.resolve();
      expect(nativeAppended).toHaveLength(3);
      expect(Array.from(nativeAppended[2] ?? [])).toEqual(Array.from(mediaChunk1));

      virtualizer.dispose();
    } finally {
      g['MediaSource'] = prevMS;
      g['SourceBuffer'] = prevSB;
      URL.createObjectURL = origCreateObjectURL;
    }
  });

  it('ignores stale old <audio> element teardown on track switch and resolves lazy-loaded playlist tracks without hanging at 0:00', async () => {
    const kv = new InMemoryStorage();
    const sessionObserver = new SoundCloudSessionObserver(kv);
    sessionObserver.ingestUserOrSessionPayload(
      { apiClient: { id: 'sc_client_test_456' }, features: ['hq_audio'] },
      'https://api-v2.soundcloud.com/me',
    );
    sessionObserver.observeApiRequest(
      'https://api-v2.soundcloud.com/me?client_id=sc_client_test_456',
      { Authorization: 'OAuth synthetic_token_456' },
    );

    const catalog = new SoundCloudTrackCatalog();
    const outbound: MainToIsolatedMessage[] = [];
    let perfNow = 10_000;
    let domHintPermalink = '/synthetic-indie/track-101';

    const virtualizer = new MaestroVirtualizerController({
      catalog,
      sessionObserver,
      sendToIsolated: (msg) => outbound.push(msg),
      nowPerfMs: () => perfNow,
      resolveDomTrackHint: () => ({
        permalinkOrPath: domHintPermalink,
        isPlayerBadge: true,
      }),
    });

    virtualizer.handleIsolatedMessage({
      type: 'sync_runtime_state',
      handoffEnabled: true,
      seekDebounceMs: HEOS_SEEK_DEBOUNCE_MS,
      connectionState: 'connected',
      activeOutput: makeHeosOutput(true),
      lastAckedCommandSeq: 0,
    });

    catalog.ingestPayload(
      makeHqPlayablePayload('101', 'Track One'),
      'https://api-v2.soundcloud.com/tracks/101',
    );
    catalog.ingestPayload(
      makeHqPlayablePayload('102', 'Track Two'),
      'https://api-v2.soundcloud.com/tracks/102',
    );

    // Track 1 starts on audioEl1
    const audioEl1 = new EventTarget();
    virtualizer.interceptMediaSourceReset(audioEl1, 'blob:https://soundcloud.com/track-1');
    virtualizer.interceptPlay(audioEl1, 'blob:https://soundcloud.com/track-1');
    expect(outbound.filter((m) => m.type === 'request_load_track')).toHaveLength(1);

    // Track 2 starts on a NEW audioEl2, THEN SoundCloud tears down audioEl1!
    domHintPermalink = '/synthetic-indie/track-102';
    const audioEl2 = new EventTarget();
    virtualizer.interceptMediaSourceReset(audioEl2, 'blob:https://soundcloud.com/track-2');
    virtualizer.interceptPlay(audioEl2, 'blob:https://soundcloud.com/track-2');
    const loadsAfterTrack2 = outbound.filter((m) => m.type === 'request_load_track');
    expect(loadsAfterTrack2).toHaveLength(2);
    const track2Seq = loadsAfterTrack2[1]!.commandSeq;

    // Receiver confirms Track 2 playing at 5_000 ms
    virtualizer.applyTelemetry(
      {
        protocolVersion: PROTOCOL_VERSION,
        serverSeq: 2,
        phase: 'playing',
        activeOutputId: 'heos_0123456789abcdef',
        activeBackend: 'heos_upnp',
        volumeMode: 'bit_perfect',
        fixedGainDb: 0,
        sampleRateHz: 44100,
        bitDepth: 24,
        positionMs: 5_000,
        durationMs: 240_000,
        bufferedMs: 30_000,
        track: {
          trackId: '102',
          permalinkUrl: 'https://soundcloud.com/synthetic-indie/track-102',
          title: 'Track Two',
          artist: 'Synthetic Indie Artist',
          durationMs: 240_000,
        },
        timestampMs: 1_700_000_000_000,
      },
      track2Seq,
    );

    // SoundCloud tears down old audioEl1 (pause -> removeAttribute('src') -> load() -> currentTime=0)
    virtualizer.interceptPause(audioEl1);
    virtualizer.interceptMediaSourceReset(audioEl1, '');
    virtualizer.interceptMediaElementLoad(audioEl1);
    virtualizer.interceptSeekSeconds(audioEl1, 0);

    // Track 2 MUST stay playing at >= 5.0s with ZERO spurious pause commands sent!
    expect(virtualizer.getPaused()).toBe(false);
    expect(virtualizer.getCurrentTimeSeconds()).toBeGreaterThanOrEqual(5);
    expect(outbound.some((m) => m.type === 'request_set_paused' && m.paused === true)).toBe(false);

    // Lazy-loaded Track 3 (not in catalog yet when play() fires -> arrives via catalog.ingestPayload 80ms later!)
    domHintPermalink = '/synthetic-indie/track-103';
    const audioEl3 = new EventTarget();
    virtualizer.interceptMediaSourceReset(audioEl3, 'blob:https://soundcloud.com/track-3');
    const pendingRes = virtualizer.interceptPlay(audioEl3, 'blob:https://soundcloud.com/track-3');
    expect(pendingRes.handledRemotely).toBe(true);
    expect(outbound.filter((m) => m.type === 'request_load_track')).toHaveLength(2);

    // 80ms later, SoundCloud's lazy `api-v2/tracks?ids=103` returns and indexes Track 3!
    await new Promise<void>((r) => setTimeout(r, 80));
    catalog.ingestPayload(
      makeHqPlayablePayload('103', 'Lazy Playlist Track Three'),
      'https://api-v2.soundcloud.com/tracks?ids=103',
    );

    const loadsAfterTrack3 = outbound.filter((m) => m.type === 'request_load_track');
    expect(loadsAfterTrack3).toHaveLength(3);
    expect(loadsAfterTrack3[2]?.type === 'request_load_track' && loadsAfterTrack3[2].locator.track.trackId).toBe('103');

    perfNow += 500;
    virtualizer.dispose();
  });
});
