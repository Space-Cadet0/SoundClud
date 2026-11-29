#![forbid(unsafe_code)]

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::Router;
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use soundclud_receiver::backends::heos_discovery::HeosDiscoverySeed;
use soundclud_receiver::backends::heos_soap::extract_xml_tag_text;
use soundclud_receiver::protocol::{
    AccountTier, ClientWsCommand, DiscoverResponse, EphemeralSoundCloudAuth, OutputCapabilities,
    OutputDevice, OutputDeviceKind, OutputTransport, PairRequest, PairResponse, PlayableProtocol,
    PlaybackPhase, SelectedTranscodingDescriptor, ServerWsEvent, SourceSampleRateHz,
    StreamLocatorPayload, StreamQualityTier, TelemetryProtocol, TrackMetadata, PROTOCOL_VERSION,
};
use soundclud_receiver::{ReceiverDaemonConfig, ReceiverServer};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

struct MockNativeDrmHeosState {
    power_on: AtomicBool,
    soundcloud_available: AtomicBool,
    soundcloud_sid: u32,
    reject_add_to_queue: AtomicBool,
    emit_playback_error: AtomicBool,
    queued_commands: Mutex<Vec<String>>,
    transport_state: Mutex<String>,
    track_uri: Mutex<String>,
    rel_time_sec: AtomicU64,
    last_seek_target: Mutex<Option<String>>,
}

fn format_hms(total_sec: u64) -> String {
    let h = total_sec / 3600;
    let m = (total_sec % 3600) / 60;
    let s = total_sec % 60;
    format!("{h:02}:{m:02}:{s:02}")
}

fn build_sine_wav_16bit(sample_rate: u32, frames: usize, freq_hz: f64) -> Vec<u8> {
    let data_len = u32::try_from(frames * 4).unwrap();
    let mut out = Vec::with_capacity(44 + frames * 4);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 4).to_le_bytes());
    out.extend_from_slice(&4u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for i in 0..frames {
        let t = i as f64 / f64::from(sample_rate);
        let s = (2.0 * std::f64::consts::PI * freq_hz * t).sin() * 0.4;
        #[allow(clippy::cast_possible_truncation)]
        let pcm16 = (s * 32767.0).round() as i16;
        out.extend_from_slice(&pcm16.to_le_bytes());
        out.extend_from_slice(&(-pcm16).to_le_bytes());
    }
    out
}

#[tokio::test]
async fn executes_heos_native_drm_handoff_seek_pause_track_ended_and_flac_return_plus_clean_fallbacks(
) {
    let temp = tempfile::tempdir().expect("tempdir");

    let heos_state = Arc::new(MockNativeDrmHeosState {
        power_on: AtomicBool::new(false),
        soundcloud_available: AtomicBool::new(true),
        // Non-9 dynamic sid proves zero hardcoded sid=9 assumptions!
        soundcloud_sid: 18,
        reject_add_to_queue: AtomicBool::new(false),
        emit_playback_error: AtomicBool::new(false),
        queued_commands: Mutex::new(Vec::new()),
        transport_state: Mutex::new("STOPPED".to_string()),
        track_uri: Mutex::new(String::new()),
        rel_time_sec: AtomicU64::new(0),
        last_seek_target: Mutex::new(None),
    });

    // 1. Mock HEOS CLI TCP (:1255 equivalent on 127.0.0.1 ephemeral port)
    let cli_listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .await
        .unwrap();
    let cli_port = cli_listener.local_addr().unwrap().port();
    let hs_cli = heos_state.clone();
    let cli_task = tokio::spawn(async move {
        while let Ok((socket, _)) = cli_listener.accept().await {
            let st = hs_cli.clone();
            tokio::spawn(async move {
                let (rh, mut wh) = socket.into_split();
                let mut lines = BufReader::new(rh).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim().to_string();
                    if trimmed.starts_with("heos://player/get_players") {
                        let under_proc = json!({
                            "heos": {
                                "command": "player/get_players",
                                "result": "success",
                                "message": "command under process"
                            }
                        });
                        let final_msg = json!({
                            "heos": {
                                "command": "player/get_players",
                                "result": "success",
                                "message": ""
                            },
                            "payload": [{
                                "name": "Synthetic HEOS Amp",
                                "pid": -77665544,
                                "model": "Synthetic Model N",
                                "ip": "127.0.0.1"
                            }]
                        });
                        let _ = wh
                            .write_all(format!("{under_proc}\r\n{final_msg}\r\n").as_bytes())
                            .await;
                    } else if trimmed.starts_with("heos://browse/get_music_sources") {
                        let avail = if st.soundcloud_available.load(Ordering::SeqCst) {
                            "true"
                        } else {
                            "false"
                        };
                        let under_proc = json!({
                            "heos": {
                                "command": "browse/get_music_sources",
                                "result": "success",
                                "message": "command under process"
                            }
                        });
                        let final_msg = json!({
                            "heos": {
                                "command": "browse/get_music_sources",
                                "result": "success",
                                "message": ""
                            },
                            "payload": [
                                {
                                    "name": "TuneIn",
                                    "type": "music_service",
                                    "sid": 3,
                                    "available": "false"
                                },
                                {
                                    "name": "SoundCloud",
                                    "type": "music_service",
                                    "sid": st.soundcloud_sid,
                                    "available": avail,
                                    "service_username": "SYNTHETIC-HEOS-SERVICE-USER-NEVER-EXPOSE"
                                }
                            ]
                        });
                        let _ = wh
                            .write_all(format!("{under_proc}\r\n{final_msg}\r\n").as_bytes())
                            .await;
                    } else if trimmed.starts_with("heos://system/register_for_change_events") {
                        let resp = json!({
                            "heos": {
                                "command": "system/register_for_change_events",
                                "result": "success",
                                "message": "enable=on"
                            }
                        });
                        let _ = wh.write_all(format!("{resp}\r\n").as_bytes()).await;
                    } else if trimmed.starts_with("heos://browse/add_to_queue") {
                        st.queued_commands.lock().unwrap().push(trimmed.clone());
                        let under_proc = json!({
                            "heos": {
                                "command": "browse/add_to_queue",
                                "result": "success",
                                "message": "command under process"
                            }
                        });
                        let _ = wh.write_all(format!("{under_proc}\r\n").as_bytes()).await;

                        if st.reject_add_to_queue.load(Ordering::SeqCst) {
                            let fail_msg = json!({
                                "heos": {
                                    "command": "browse/add_to_queue",
                                    "result": "fail",
                                    "message": "eid=8&text=User not logged in&sid=18"
                                }
                            });
                            let _ = wh.write_all(format!("{fail_msg}\r\n").as_bytes()).await;
                        } else {
                            let tid = trimmed
                                .split("mid=soundcloud:tracks:")
                                .nth(1)
                                .and_then(|s| s.split('&').next())
                                .unwrap_or("0");
                            let ok_msg = json!({
                                "heos": {
                                    "command": "browse/add_to_queue",
                                    "result": "success",
                                    "message": format!("pid=-77665544&sid={}&mid=soundcloud:tracks:{tid}&aid=4", st.soundcloud_sid)
                                }
                            });
                            let _ = wh.write_all(format!("{ok_msg}\r\n").as_bytes()).await;

                            if st.emit_playback_error.load(Ordering::SeqCst) {
                                *st.transport_state.lock().unwrap() = "STOPPED".to_string();
                                let stop_ev = json!({
                                    "heos": {
                                        "command": "event/player_state_changed",
                                        "message": "pid=-77665544&state=stop"
                                    }
                                });
                                let err_ev = json!({
                                    "heos": {
                                        "command": "event/player_playback_error",
                                        "message": "pid=-77665544&error=Unable to stream from SoundCloud. Please try again later."
                                    }
                                });
                                let _ = wh
                                    .write_all(format!("{stop_ev}\r\n{err_ev}\r\n").as_bytes())
                                    .await;
                            } else {
                                *st.track_uri.lock().unwrap() = format!(
                                    "aiosws://soundcloud/track/soundcloud%3Atracks%3A{tid}/?userinfo=synthetic"
                                );
                                *st.transport_state.lock().unwrap() = "PLAYING".to_string();
                                st.rel_time_sec.store(2, Ordering::SeqCst);
                                let play_ev = json!({
                                    "heos": {
                                        "command": "event/player_state_changed",
                                        "message": "pid=-77665544&state=play"
                                    }
                                });
                                let _ = wh.write_all(format!("{play_ev}\r\n").as_bytes()).await;
                            }
                        }
                    } else if trimmed.starts_with("heos://player/get_volume") {
                        let resp = json!({
                            "heos": {
                                "command": "player/get_volume",
                                "result": "success",
                                "message": "pid=-77665544&level=32"
                            }
                        });
                        let _ = wh.write_all(format!("{resp}\r\n").as_bytes()).await;
                    } else if trimmed.starts_with("heos://player/get_mute") {
                        let resp = json!({
                            "heos": {
                                "command": "player/get_mute",
                                "result": "success",
                                "message": "pid=-77665544&state=off"
                            }
                        });
                        let _ = wh.write_all(format!("{resp}\r\n").as_bytes()).await;
                    } else {
                        let resp = json!({
                            "heos": { "command": "ok", "result": "success", "message": "" }
                        });
                        let _ = wh.write_all(format!("{resp}\r\n").as_bytes()).await;
                    }
                }
            });
        }
    });

    // 2. Mock HEOS UPnP HTTP/SOAP server (:60006 equivalent on 127.0.0.1 ephemeral port)
    let upnp_listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .await
        .unwrap();
    let upnp_addr = upnp_listener.local_addr().unwrap();
    let hs_upnp = heos_state.clone();
    let upnp_router = Router::new()
        .route(
            "/description.xml",
            get(|| async move {
                r#"<?xml version="1.0"?>
                <root xmlns="urn:schemas-upnp-org:device-1-0">
                  <device>
                    <deviceType>urn:schemas-denon-com:device:ACT-Denon:1</deviceType>
                    <friendlyName>Fallback Name</friendlyName>
                    <modelName>Synthetic Model N</modelName>
                    <UDN>uuid:synthetic-drm-unit-0001</UDN>
                    <serviceList>
                      <service>
                        <serviceType>urn:schemas-denon-com:service:ACT:1</serviceType>
                        <controlURL>/ACT/control</controlURL>
                      </service>
                      <service>
                        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
                        <controlURL>/AVT/control</controlURL>
                      </service>
                    </serviceList>
                  </device>
                </root>"#
            }),
        )
        .route(
            "/ACT/control",
            post(
                |State(st): State<Arc<MockNativeDrmHeosState>>, headers: HeaderMap, _body: String| async move {
                    let action = headers
                        .get("SOAPAction")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if action.contains("SetDevicePowerState") {
                        st.power_on.store(true, Ordering::SeqCst);
                        return (
                            StatusCode::OK,
                            "<s:Envelope><s:Body><u:SetDevicePowerStateResponse/></s:Body></s:Envelope>"
                                .to_string(),
                        );
                    }
                    let val = if st.power_on.load(Ordering::SeqCst) {
                        "ON"
                    } else {
                        "OFF"
                    };
                    (
                        StatusCode::OK,
                        format!(
                            "<s:Envelope><s:Body><u:GetDevicePowerStateResponse><devicePower>{val}</devicePower></u:GetDevicePowerStateResponse></s:Body></s:Envelope>"
                        ),
                    )
                },
            ),
        )
        .route(
            "/AVT/control",
            post(
                |State(st): State<Arc<MockNativeDrmHeosState>>, headers: HeaderMap, body: String| async move {
                    let action = headers
                        .get("SOAPAction")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if action.contains("SetAVTransportURI") {
                        if let Some(uri) = extract_xml_tag_text(&body, "CurrentURI") {
                            *st.track_uri.lock().unwrap() = uri;
                        }
                    } else if action.contains("#Play") {
                        *st.transport_state.lock().unwrap() = "PLAYING".to_string();
                    } else if action.contains("#Pause") {
                        *st.transport_state.lock().unwrap() = "PAUSED_PLAYBACK".to_string();
                    } else if action.contains("#Stop") {
                        *st.transport_state.lock().unwrap() = "STOPPED".to_string();
                    } else if action.contains("#Seek") {
                        if let Some(target) = extract_xml_tag_text(&body, "Target") {
                            *st.last_seek_target.lock().unwrap() = Some(target.clone());
                            let parts: Vec<u64> =
                                target.split(':').filter_map(|p| p.parse().ok()).collect();
                            if parts.len() == 3 {
                                let secs = parts[0] * 3600 + parts[1] * 60 + parts[2];
                                st.rel_time_sec.store(secs, Ordering::SeqCst);
                            }
                        }
                    } else if action.contains("GetPositionInfo") {
                        let uri = st.track_uri.lock().unwrap().clone();
                        let rel = format_hms(st.rel_time_sec.load(Ordering::SeqCst));
                        return (
                            StatusCode::OK,
                            format!(
                                "<s:Envelope><s:Body><u:GetPositionInfoResponse><TrackURI>{uri}</TrackURI><RelTime>{rel}</RelTime><TrackDuration>00:03:33</TrackDuration></u:GetPositionInfoResponse></s:Body></s:Envelope>"
                            ),
                        );
                    } else if action.contains("GetTransportInfo") {
                        let ts = st.transport_state.lock().unwrap().clone();
                        return (
                            StatusCode::OK,
                            format!(
                                "<s:Envelope><s:Body><u:GetTransportInfoResponse><CurrentTransportState>{ts}</CurrentTransportState></u:GetTransportInfoResponse></s:Body></s:Envelope>"
                            ),
                        );
                    }
                    (
                        StatusCode::OK,
                        "<s:Envelope><s:Body><u:Ok/></s:Body></s:Envelope>".to_string(),
                    )
                },
            ),
        )
        .with_state(hs_upnp);
    let upnp_task = tokio::spawn(async move {
        let _ = axum::serve(upnp_listener, upnp_router).await;
    });

    // 3. Mock progressive WAV server for subsequent non-DRM HQ track return
    let wav_bytes = build_sine_wav_16bit(44_100, 44_100 / 2, 440.0);
    let media_listener = TcpListener::bind(SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0))
        .await
        .unwrap();
    let media_base = format!("http://{}", media_listener.local_addr().unwrap());
    let media_router = Router::new().route(
        "/hq.wav",
        get(move || {
            let wb = wav_bytes.clone();
            async move { wb }
        }),
    );
    let media_task = tokio::spawn(async move {
        let _ = axum::serve(media_listener, media_router).await;
    });

    // 4. Start ReceiverServer with both CoreAudio TOSLINK and HEOS outputs
    let mut cfg = ReceiverDaemonConfig {
        bind_addr: SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0),
        state_dir: temp.path().to_path_buf(),
        receiver_name: Some("DRM Test Receiver".to_string()),
        enable_lan_discovery: false,
        ..Default::default()
    };
    cfg.local_mpv.spawn_mpv_process = false;
    cfg.local_mpv.injected_outputs = Some(vec![OutputDevice {
        id: "coreaudio/OpticalOut:spdf".to_string(),
        kind: OutputDeviceKind::Coreaudio,
        name: "Optical Out".to_string(),
        model: None,
        transport: OutputTransport::OpticalToslink,
        is_recommended_default: false,
        is_available: true,
        standby_state: None,
        capabilities: OutputCapabilities::for_local(OutputDeviceKind::Coreaudio),
    }]);
    cfg.heos.enable_lan_multicast = false;
    cfg.heos.poll_interval = Duration::from_millis(80);
    cfg.heos.transition_poll_interval = Duration::from_millis(50);
    cfg.heos.discovery_seeds = vec![HeosDiscoverySeed {
        description_url: format!("http://{upnp_addr}/description.xml"),
        cli_port,
    }];

    let server = ReceiverServer::start(cfg).await.expect("start server");
    let srv_addr = server.local_addr();
    let client = reqwest::Client::new();

    // Verify /api/v1/discover advertises supportsNativeDrmHandoff=true on HEOS, false on TOSLINK, and zero PII
    let disc_text = client
        .get(format!("http://{srv_addr}/api/v1/discover"))
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(!disc_text.contains("SYNTHETIC-HEOS-SERVICE-USER-NEVER-EXPOSE"));
    let disc: DiscoverResponse = serde_json::from_str(&disc_text).unwrap();
    let heos_out = disc
        .outputs
        .iter()
        .find(|o| o.kind == OutputDeviceKind::HeosUpnp)
        .expect("HEOS output discovered");
    let toslink_out = disc
        .outputs
        .iter()
        .find(|o| o.kind == OutputDeviceKind::Coreaudio)
        .expect("TOSLINK output discovered");
    assert!(heos_out.capabilities.supports_native_drm_handoff);
    assert!(!toslink_out.capabilities.supports_native_drm_handoff);

    // Pair & open WebSocket
    let pair = client
        .post(format!("http://{srv_addr}/api/v1/pair"))
        .json(&PairRequest {
            protocol_version: PROTOCOL_VERSION.to_string(),
            client_label: "DRM E2E Test".to_string(),
            controller_id: "ctrl_drm".to_string(),
        })
        .send()
        .await
        .unwrap()
        .json::<PairResponse>()
        .await
        .unwrap();

    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{srv_addr}/api/v1/ws"))
        .await
        .unwrap();
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::Hello {
            protocol_version: PROTOCOL_VERSION.to_string(),
            pairing_token: pair.pairing_token,
            controller_id: "ctrl_drm".to_string(),
            client_label: "DRM E2E Test".to_string(),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    // Wait for Welcome
    loop {
        let msg = ws.next().await.unwrap().unwrap();
        if let Message::Text(t) = msg {
            if let Ok(ServerWsEvent::Welcome { .. }) = serde_json::from_str(&t) {
                break;
            }
        }
    }

    let drm_track = TrackMetadata {
        track_id: "300720690".to_string(),
        permalink_url: "https://soundcloud.com/placeboworld/placebo-every-you-every-me".to_string(),
        title: "Every You Every Me".to_string(),
        artist: "PLACEBO (Official)".to_string(),
        artwork_url: None,
        duration_ms: 213_000,
        waveform_url: None,
    };

    // Case A: Non-HEOS TOSLINK output -> emits DrmFallbackRequired (never Error phase!)
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::LoadDrmTrack {
            command_seq: 1,
            locator_id: "loc_drm_toslink".to_string(),
            track: drm_track.clone(),
            account_tier: AccountTier::GoPlus,
            start_position_ms: 0,
            preferred_output_id: Some(toslink_out.id.clone()),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    let mut got_toslink_fallback = false;
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(400), ws.next()).await
        {
            if let Ok(ServerWsEvent::DrmFallbackRequired {
                track_id,
                locator_id,
                command_seq,
                ..
            }) = serde_json::from_str::<ServerWsEvent>(&t)
            {
                assert_eq!(track_id, "300720690");
                assert_eq!(locator_id, "loc_drm_toslink");
                assert_eq!(command_seq, Some(1));
                got_toslink_fallback = true;
                break;
            }
        }
    }
    assert!(got_toslink_fallback);
    assert_eq!(
        server.coordinator().telemetry_snapshot().phase,
        PlaybackPhase::Idle
    );

    // Case B: HEOS output with SoundCloud signed in -> wakes standby amp, queues sid=18 & mid=soundcloud:tracks:300720690
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::LoadDrmTrack {
            command_seq: 2,
            locator_id: "loc_drm_heos".to_string(),
            track: drm_track.clone(),
            account_tier: AccountTier::GoPlus,
            start_position_ms: 0,
            preferred_output_id: Some(heos_out.id.clone()),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let mut saw_heos_native_playing = false;
    let deadline = Instant::now() + Duration::from_secs(4);
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(500), ws.next()).await
        {
            if let Ok(ServerWsEvent::StateTick { telemetry, .. }) =
                serde_json::from_str::<ServerWsEvent>(&t)
            {
                if telemetry.phase == PlaybackPhase::Playing {
                    let info = telemetry.stream_info.expect("stream_info present");
                    assert_eq!(info.protocol, TelemetryProtocol::HeosNativeSc);
                    assert_eq!(info.bitrate_kbps, 128);
                    assert_eq!(
                        telemetry.track.as_ref().map(|tr| tr.track_id.as_str()),
                        Some("300720690")
                    );
                    saw_heos_native_playing = true;
                    break;
                }
            }
        }
    }
    assert!(saw_heos_native_playing);
    assert!(heos_state.power_on.load(Ordering::SeqCst));
    {
        let cmds = heos_state.queued_commands.lock().unwrap();
        assert_eq!(cmds.len(), 1);
        assert_eq!(
            cmds[0],
            "heos://browse/add_to_queue?pid=-77665544&sid=18&mid=soundcloud:tracks:300720690&aid=4"
        );
    }

    // Waveform Seek to 60_000 ms (00:01:00)
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::Seek {
            command_seq: 3,
            position_ms: 60_000,
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if heos_state.last_seek_target.lock().unwrap().as_deref() == Some("00:01:00") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(
        heos_state.last_seek_target.lock().unwrap().as_deref(),
        Some("00:01:00")
    );

    // Pause and Resume
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::SetPaused {
            command_seq: 4,
            paused: true,
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if server.coordinator().telemetry_snapshot().phase == PlaybackPhase::Paused {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(
        server.coordinator().telemetry_snapshot().phase,
        PlaybackPhase::Paused
    );

    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::SetPaused {
            command_seq: 5,
            paused: false,
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if server.coordinator().telemetry_snapshot().phase == PlaybackPhase::Playing {
            break;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    assert_eq!(
        server.coordinator().telemetry_snapshot().phase,
        PlaybackPhase::Playing
    );

    // Simulate near-end completion -> verifies TrackEnded emitted
    heos_state.rel_time_sec.store(212, Ordering::SeqCst);
    tokio::time::sleep(Duration::from_millis(2600)).await;
    *heos_state.transport_state.lock().unwrap() = "STOPPED".to_string();

    let mut saw_track_ended = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(400), ws.next()).await
        {
            if let Ok(ServerWsEvent::TrackEnded {
                track_id,
                locator_id,
            }) = serde_json::from_str::<ServerWsEvent>(&t)
            {
                assert_eq!(track_id, "300720690");
                assert_eq!(locator_id, "loc_drm_heos");
                saw_track_ended = true;
                break;
            }
        }
    }
    assert!(saw_track_ended);

    // Case C: Next track in mixed queue is standard Go+ HQ -> seamlessly returns to /heos/{token}/stream.flac!
    let mut hq_loc = sample_progressive_locator(&media_base);
    hq_loc.locator_id = "loc_hq_return".to_string();

    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::LoadTrack {
            command_seq: 6,
            locator: Box::new(hq_loc),
            preferred_output_id: Some(heos_out.id.clone()),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let deadline = Instant::now() + Duration::from_secs(4);
    let mut returned_to_flac = false;
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(400), ws.next()).await
        {
            if let Ok(ServerWsEvent::StateTick { telemetry, .. }) =
                serde_json::from_str::<ServerWsEvent>(&t)
            {
                if telemetry.phase == PlaybackPhase::Playing
                    && telemetry
                        .stream_info
                        .as_ref()
                        .is_some_and(|i| i.protocol == TelemetryProtocol::Progressive)
                {
                    returned_to_flac = true;
                    break;
                }
            }
        }
    }
    assert!(returned_to_flac);
    assert!(heos_state
        .track_uri
        .lock()
        .unwrap()
        .contains("/stream.flac"));

    // Case D: Unlinked HEOS SoundCloud account (`available: "false"`) or malicious trackId -> DrmFallbackRequired
    heos_state
        .soundcloud_available
        .store(false, Ordering::SeqCst);
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::LoadDrmTrack {
            command_seq: 7,
            locator_id: "loc_unlinked".to_string(),
            track: drm_track.clone(),
            account_tier: AccountTier::GoPlus,
            start_position_ms: 0,
            preferred_output_id: Some(heos_out.id.clone()),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let mut got_unlinked_fallback = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(400), ws.next()).await
        {
            if let Ok(ServerWsEvent::DrmFallbackRequired { locator_id, .. }) =
                serde_json::from_str::<ServerWsEvent>(&t)
            {
                if locator_id == "loc_unlinked" {
                    got_unlinked_fallback = true;
                    break;
                }
            }
        }
    }
    assert!(got_unlinked_fallback);
    assert_eq!(
        server.coordinator().telemetry_snapshot().phase,
        PlaybackPhase::Idle
    );

    // Case E: Label-restricted track (`browse/add_to_queue` returns success, then HEOS emits
    // `event/player_playback_error: Unable to stream from SoundCloud`) -> must fail fast and emit
    // `DrmFallbackRequired` while leaving backend cleanly Idle (never faking Playing at 0:00!).
    heos_state
        .soundcloud_available
        .store(true, Ordering::SeqCst);
    heos_state.emit_playback_error.store(true, Ordering::SeqCst);
    let mut blocked_track = drm_track.clone();
    blocked_track.track_id = "255770587".to_string();
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::LoadDrmTrack {
            command_seq: 9,
            locator_id: "loc_playback_err".to_string(),
            track: blocked_track,
            account_tier: AccountTier::GoPlus,
            start_position_ms: 0,
            preferred_output_id: Some(heos_out.id.clone()),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let mut got_playback_err_fallback = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(400), ws.next()).await
        {
            if let Ok(ServerWsEvent::DrmFallbackRequired {
                track_id,
                locator_id,
                reason,
                command_seq,
            }) = serde_json::from_str::<ServerWsEvent>(&t)
            {
                if locator_id == "loc_playback_err" {
                    assert_eq!(track_id, "255770587");
                    assert_eq!(command_seq, Some(9));
                    assert!(reason.contains("Unable to stream from SoundCloud"));
                    got_playback_err_fallback = true;
                    break;
                }
            }
        }
    }
    assert!(got_playback_err_fallback);
    assert_eq!(
        server.coordinator().telemetry_snapshot().phase,
        PlaybackPhase::Idle
    );
    heos_state
        .emit_playback_error
        .store(false, Ordering::SeqCst);

    // Malicious trackId injection attempt (`123&aid=4\r\n`) must be rejected without touching TCP CLI!
    heos_state
        .soundcloud_available
        .store(true, Ordering::SeqCst);
    let prev_cmd_count = heos_state.queued_commands.lock().unwrap().len();
    let mut bad_track = drm_track;
    bad_track.track_id = "123&aid=4\r\nheos://system/sign_out".to_string();
    ws.send(Message::Text(
        serde_json::to_string(&ClientWsCommand::LoadDrmTrack {
            command_seq: 8,
            locator_id: "loc_bad_id".to_string(),
            track: bad_track,
            account_tier: AccountTier::GoPlus,
            start_position_ms: 0,
            preferred_output_id: Some(heos_out.id.clone()),
        })
        .unwrap()
        .into(),
    ))
    .await
    .unwrap();

    let mut got_bad_id_fallback = false;
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline {
        if let Ok(Some(Ok(Message::Text(t)))) =
            tokio::time::timeout(Duration::from_millis(400), ws.next()).await
        {
            if let Ok(ServerWsEvent::DrmFallbackRequired { locator_id, .. }) =
                serde_json::from_str::<ServerWsEvent>(&t)
            {
                if locator_id == "loc_bad_id" {
                    got_bad_id_fallback = true;
                    break;
                }
            }
        }
    }
    assert!(got_bad_id_fallback);
    assert_eq!(
        heos_state.queued_commands.lock().unwrap().len(),
        prev_cmd_count
    );

    server.shutdown().await;
    cli_task.abort();
    upnp_task.abort();
    media_task.abort();
}

fn sample_progressive_locator(media_base: &str) -> StreamLocatorPayload {
    StreamLocatorPayload {
        locator_id: "loc_prog".to_string(),
        track: TrackMetadata {
            track_id: "554433".to_string(),
            permalink_url: "https://soundcloud.com/synthetic/hq-track".to_string(),
            title: "Synthetic HQ Track".to_string(),
            artist: "Synthetic Artist".to_string(),
            artwork_url: None,
            duration_ms: 500,
            waveform_url: None,
        },
        selected: SelectedTranscodingDescriptor {
            resolve_url: format!("{media_base}/hq.wav"),
            preset: "aac_256k".to_string(),
            protocol: PlayableProtocol::Progressive,
            mime_type: "audio/wav".to_string(),
            quality: StreamQualityTier::Hq,
            bitrate_kbps: 256,
            sample_rate_hz: SourceSampleRateHz::Hz44100,
            initial_playlist_url: Some(format!("{media_base}/hq.wav")),
        },
        fallback_transcodings: Vec::new(),
        auth: EphemeralSoundCloudAuth {
            client_id: "synthetic_client_id".to_string(),
            oauth_token: None,
            track_authorization: None,
            secret_token: None,
            account_tier: AccountTier::GoPlus,
        },
        start_position_ms: 0,
    }
}
