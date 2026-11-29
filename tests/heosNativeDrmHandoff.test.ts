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
});
