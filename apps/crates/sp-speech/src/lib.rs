// SPDX-License-Identifier: Apache-2.0
//! Native Apple speech recognition session state machine and Tauri plugin `speech`.

pub mod apple;
pub mod caller;
#[cfg(feature = "plugin")]
pub mod plugin;

#[cfg(feature = "plugin")]
pub use plugin::init;

use serde::{Deserialize, Serialize};
use std::fmt;
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatus {
    pub available: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SpeechErrorCode {
    NotAllowed,
    AudioCapture,
    NoSpeech,
    Network,
    LanguageNotSupported,
    Unsupported,
    Unknown,
}

impl SpeechErrorCode {
    pub fn from_code(code: &str) -> Self {
        match code {
            "not-allowed" => Self::NotAllowed,
            "audio-capture" => Self::AudioCapture,
            "no-speech" => Self::NoSpeech,
            "network" => Self::Network,
            "language-not-supported" => Self::LanguageNotSupported,
            "unsupported" => Self::Unsupported,
            _ => Self::Unknown,
        }
    }

    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::NotAllowed => "not-allowed",
            Self::AudioCapture => "audio-capture",
            Self::NoSpeech => "no-speech",
            Self::Network => "network",
            Self::LanguageNotSupported => "language-not-supported",
            Self::Unsupported => "unsupported",
            Self::Unknown => "unknown",
        }
    }
}

impl fmt::Display for SpeechErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SpeechEvent {
    Start,
    #[serde(rename_all = "camelCase")]
    Result {
        text: String,
        is_final: bool,
    },
    Error {
        code: SpeechErrorCode,
    },
    End,
}

pub trait EventSink: Send + Sync + 'static {
    fn send(&self, event: SpeechEvent);
}

pub trait SpeechBackend: Send + Sync + 'static {
    fn available(&self) -> bool;
    fn start(
        &self,
        run_id: u64,
        lang: Option<&str>,
        sink: Arc<dyn EventSink>,
    ) -> Result<(), SpeechErrorCode>;
    fn stop(&self, run_id: u64);
    fn abort(&self, run_id: u64);
}

struct ActiveRun {
    run_id: u64,
    sink: Arc<dyn EventSink>,
}

struct ControllerState {
    next_run_id: u64,
    active: Option<ActiveRun>,
}

struct GuardedSink {
    run_id: u64,
    state: Arc<Mutex<ControllerState>>,
    inner: Arc<dyn EventSink>,
}

impl EventSink for GuardedSink {
    fn send(&self, event: SpeechEvent) {
        let should_forward = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let matches = st
                .active
                .as_ref()
                .is_some_and(|active| active.run_id == self.run_id);
            if matches && matches!(event, SpeechEvent::End) {
                st.active = None;
            }
            matches
        };

        if should_forward {
            self.inner.send(event);
        }
    }
}

pub struct SpeechController {
    backend: Arc<dyn SpeechBackend>,
    state: Arc<Mutex<ControllerState>>,
}

impl SpeechController {
    pub fn new(backend: Arc<dyn SpeechBackend>) -> Self {
        Self {
            backend,
            state: Arc::new(Mutex::new(ControllerState {
                next_run_id: 0,
                active: None,
            })),
        }
    }

    pub fn status(&self) -> SpeechStatus {
        SpeechStatus {
            available: self.backend.available(),
        }
    }

    pub fn start(
        &self,
        lang: Option<&str>,
        sink: Arc<dyn EventSink>,
    ) -> Result<u64, SpeechErrorCode> {
        if !self.backend.available() {
            return Err(SpeechErrorCode::Unsupported);
        }

        let (run_id, prev) = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.next_run_id = st.next_run_id.wrapping_add(1).max(1);
            let run_id = st.next_run_id;
            let prev = st.active.replace(ActiveRun {
                run_id,
                sink: Arc::clone(&sink),
            });
            (run_id, prev)
        };

        if let Some(prev) = prev {
            self.backend.abort(prev.run_id);
            prev.sink.send(SpeechEvent::End);
        }

        let guarded = Arc::new(GuardedSink {
            run_id,
            state: Arc::clone(&self.state),
            inner: sink,
        });

        if let Err(code) = self.backend.start(run_id, lang, guarded) {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.active.as_ref().is_some_and(|a| a.run_id == run_id) {
                st.active = None;
            }
            return Err(code);
        }

        Ok(run_id)
    }

    pub fn stop(&self, run_id: u64) {
        let is_active = {
            let st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.active.as_ref().is_some_and(|a| a.run_id == run_id)
        };
        if is_active {
            self.backend.stop(run_id);
        }
    }

    pub fn abort(&self, run_id: u64) {
        let was_active = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            if st.active.as_ref().is_some_and(|a| a.run_id == run_id) {
                st.active = None;
                true
            } else {
                false
            }
        };
        if was_active {
            self.backend.abort(run_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::apple::UnsupportedBackend;
    use std::collections::HashMap;

    #[derive(Default)]
    struct RecordingSink {
        events: Mutex<Vec<SpeechEvent>>,
    }

    impl RecordingSink {
        fn take(&self) -> Vec<SpeechEvent> {
            std::mem::take(&mut *self.events.lock().unwrap())
        }
    }

    impl EventSink for RecordingSink {
        fn send(&self, event: SpeechEvent) {
            self.events.lock().unwrap().push(event);
        }
    }

    #[derive(Default)]
    struct FakeBackend {
        started: Mutex<Vec<(u64, Option<String>)>>,
        stopped: Mutex<Vec<u64>>,
        aborted: Mutex<Vec<u64>>,
        sinks: Mutex<HashMap<u64, Arc<dyn EventSink>>>,
    }

    impl FakeBackend {
        fn emit(&self, run_id: u64, event: SpeechEvent) {
            let sink = self.sinks.lock().unwrap().get(&run_id).cloned();
            if let Some(sink) = sink {
                sink.send(event);
            }
        }
    }

    impl SpeechBackend for FakeBackend {
        fn available(&self) -> bool {
            true
        }

        fn start(
            &self,
            run_id: u64,
            lang: Option<&str>,
            sink: Arc<dyn EventSink>,
        ) -> Result<(), SpeechErrorCode> {
            self.started
                .lock()
                .unwrap()
                .push((run_id, lang.map(str::to_string)));
            self.sinks.lock().unwrap().insert(run_id, sink);
            Ok(())
        }

        fn stop(&self, run_id: u64) {
            self.stopped.lock().unwrap().push(run_id);
        }

        fn abort(&self, run_id: u64) {
            self.aborted.lock().unwrap().push(run_id);
        }
    }

    #[test]
    fn speech_event_serialization_matches_ipc_schema() {
        assert_eq!(
            serde_json::to_string(&SpeechEvent::Start).unwrap(),
            r#"{"kind":"start"}"#
        );
        assert_eq!(
            serde_json::to_string(&SpeechEvent::Result {
                text: "hi".into(),
                is_final: false,
            })
            .unwrap(),
            r#"{"kind":"result","text":"hi","isFinal":false}"#
        );
        assert_eq!(
            serde_json::to_string(&SpeechEvent::Error {
                code: SpeechErrorCode::NotAllowed,
            })
            .unwrap(),
            r#"{"kind":"error","code":"not-allowed"}"#
        );
        assert_eq!(
            serde_json::to_string(&SpeechEvent::End).unwrap(),
            r#"{"kind":"end"}"#
        );
    }

    #[test]
    fn starting_new_run_preempts_previous_and_drops_stale_events() {
        let backend = Arc::new(FakeBackend::default());
        let controller = SpeechController::new(backend.clone());

        let sink1 = Arc::new(RecordingSink::default());
        let run1 = controller.start(Some("en-US"), sink1.clone()).unwrap();
        backend.emit(run1, SpeechEvent::Start);
        backend.emit(
            run1,
            SpeechEvent::Result {
                text: "hello".into(),
                is_final: false,
            },
        );

        let sink2 = Arc::new(RecordingSink::default());
        let run2 = controller.start(Some("de-DE"), sink2.clone()).unwrap();
        assert!(run2 > run1);
        assert_eq!(*backend.aborted.lock().unwrap(), vec![run1]);
        assert_eq!(
            sink1.take(),
            vec![
                SpeechEvent::Start,
                SpeechEvent::Result {
                    text: "hello".into(),
                    is_final: false,
                },
                SpeechEvent::End,
            ]
        );

        // Late events from run1 after preemption are dropped.
        backend.emit(
            run1,
            SpeechEvent::Result {
                text: "late".into(),
                is_final: true,
            },
        );
        assert!(sink1.take().is_empty());

        backend.emit(run2, SpeechEvent::Start);
        assert_eq!(sink2.take(), vec![SpeechEvent::Start]);
    }

    #[test]
    fn stop_only_forwards_for_matching_active_run() {
        let backend = Arc::new(FakeBackend::default());
        let controller = SpeechController::new(backend.clone());

        let sink = Arc::new(RecordingSink::default());
        let run1 = controller.start(None, sink.clone()).unwrap();
        controller.stop(run1 + 99);
        assert!(backend.stopped.lock().unwrap().is_empty());

        controller.stop(run1);
        assert_eq!(*backend.stopped.lock().unwrap(), vec![run1]);

        backend.emit(run1, SpeechEvent::End);
        controller.stop(run1);
        assert_eq!(*backend.stopped.lock().unwrap(), vec![run1]);
    }

    #[test]
    fn abort_clears_active_session_and_suppresses_further_events() {
        let backend = Arc::new(FakeBackend::default());
        let controller = SpeechController::new(backend.clone());

        let sink = Arc::new(RecordingSink::default());
        let run1 = controller.start(None, sink.clone()).unwrap();
        backend.emit(run1, SpeechEvent::Start);
        assert_eq!(sink.take(), vec![SpeechEvent::Start]);

        controller.abort(run1 + 1);
        assert!(backend.aborted.lock().unwrap().is_empty());

        controller.abort(run1);
        assert_eq!(*backend.aborted.lock().unwrap(), vec![run1]);

        backend.emit(
            run1,
            SpeechEvent::Result {
                text: "ignored".into(),
                is_final: true,
            },
        );
        backend.emit(run1, SpeechEvent::End);
        assert!(sink.take().is_empty());
    }

    #[test]
    fn unsupported_backend_reports_unavailable_and_errors_on_start() {
        let controller = SpeechController::new(Arc::new(UnsupportedBackend));
        assert!(!controller.status().available);
        let sink = Arc::new(RecordingSink::default());
        assert_eq!(
            controller.start(Some("en-US"), sink),
            Err(SpeechErrorCode::Unsupported)
        );
    }
}
