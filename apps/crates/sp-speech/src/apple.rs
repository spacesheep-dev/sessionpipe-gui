// SPDX-License-Identifier: Apache-2.0
//! Apple Speech framework FFI bridge and cross-platform unsupported fallback.

use crate::{EventSink, SpeechBackend, SpeechErrorCode};
use std::sync::Arc;

#[derive(Debug, Default)]
pub struct UnsupportedBackend;

impl SpeechBackend for UnsupportedBackend {
    fn available(&self) -> bool {
        false
    }

    fn start(
        &self,
        _run_id: u64,
        _lang: Option<&str>,
        _sink: Arc<dyn EventSink>,
    ) -> Result<(), SpeechErrorCode> {
        Err(SpeechErrorCode::Unsupported)
    }

    fn stop(&self, _run_id: u64) {}

    fn abort(&self, _run_id: u64) {}
}

#[cfg(spspeech_swift)]
mod imp {
    use crate::{EventSink, SpeechBackend, SpeechErrorCode, SpeechEvent};
    use std::collections::HashMap;
    use std::ffi::CString;
    use std::os::raw::c_char;
    use std::sync::{Arc, Mutex, Once, OnceLock};

    const EVENT_START: i32 = 1;
    const EVENT_RESULT_PARTIAL: i32 = 2;
    const EVENT_RESULT_FINAL: i32 = 3;
    const EVENT_ERROR: i32 = 4;
    const EVENT_END: i32 = 5;

    type SpeechCallback = extern "C" fn(u64, i32, *const u8, usize);

    extern "C" {
        fn spspeech_register_callback(cb: SpeechCallback);
        fn spspeech_available() -> i32;
        fn spspeech_start(run_id: u64, lang: *const c_char) -> i32;
        fn spspeech_stop(run_id: u64);
        fn spspeech_abort(run_id: u64);
    }

    static REGISTER: Once = Once::new();
    static SINKS: OnceLock<Mutex<HashMap<u64, Arc<dyn EventSink>>>> = OnceLock::new();

    fn sinks() -> &'static Mutex<HashMap<u64, Arc<dyn EventSink>>> {
        SINKS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    extern "C" fn on_swift_event(run_id: u64, kind: i32, ptr: *const u8, len: usize) {
        let _ = std::panic::catch_unwind(|| {
            let text = if ptr.is_null() || len == 0 {
                String::new()
            } else {
                // SAFETY: Swift passes a valid UTF-8 buffer of `len` bytes for the callback's duration.
                let bytes = unsafe { std::slice::from_raw_parts(ptr, len) };
                String::from_utf8_lossy(bytes).into_owned()
            };

            let event = match kind {
                EVENT_START => SpeechEvent::Start,
                EVENT_RESULT_PARTIAL => SpeechEvent::Result {
                    text,
                    is_final: false,
                },
                EVENT_RESULT_FINAL => SpeechEvent::Result {
                    text,
                    is_final: true,
                },
                EVENT_ERROR => SpeechEvent::Error {
                    code: SpeechErrorCode::from_code(&text),
                },
                EVENT_END => SpeechEvent::End,
                _ => return,
            };

            let sink = {
                let mut map = sinks().lock().unwrap_or_else(|e| e.into_inner());
                if kind == EVENT_END {
                    map.remove(&run_id)
                } else {
                    map.get(&run_id).cloned()
                }
            };

            if let Some(sink) = sink {
                sink.send(event);
            }
        });
    }

    #[derive(Debug)]
    pub struct AppleBackend;

    impl AppleBackend {
        pub fn new() -> Self {
            REGISTER.call_once(|| unsafe {
                spspeech_register_callback(on_swift_event);
            });
            Self
        }
    }

    impl Default for AppleBackend {
        fn default() -> Self {
            Self::new()
        }
    }

    impl SpeechBackend for AppleBackend {
        fn available(&self) -> bool {
            unsafe { spspeech_available() == 1 }
        }

        fn start(
            &self,
            run_id: u64,
            lang: Option<&str>,
            sink: Arc<dyn EventSink>,
        ) -> Result<(), SpeechErrorCode> {
            {
                let mut map = sinks().lock().unwrap_or_else(|e| e.into_inner());
                map.insert(run_id, sink);
            }

            let sanitized_lang = lang
                .map(|s| s.replace('\0', ""))
                .filter(|s| !s.is_empty())
                .and_then(|s| CString::new(s).ok());
            let lang_ptr = sanitized_lang
                .as_ref()
                .map_or(std::ptr::null(), |s| s.as_ptr());

            let rc = unsafe { spspeech_start(run_id, lang_ptr) };
            if rc != 0 {
                let mut map = sinks().lock().unwrap_or_else(|e| e.into_inner());
                map.remove(&run_id);
                return Err(SpeechErrorCode::Unknown);
            }
            Ok(())
        }

        fn stop(&self, run_id: u64) {
            unsafe { spspeech_stop(run_id) };
        }

        fn abort(&self, run_id: u64) {
            {
                let mut map = sinks().lock().unwrap_or_else(|e| e.into_inner());
                map.remove(&run_id);
            }
            unsafe { spspeech_abort(run_id) };
        }
    }
}

#[cfg(spspeech_swift)]
pub use imp::AppleBackend;

pub fn default_backend() -> Arc<dyn SpeechBackend> {
    #[cfg(spspeech_swift)]
    {
        Arc::new(AppleBackend::new())
    }
    #[cfg(not(spspeech_swift))]
    {
        Arc::new(UnsupportedBackend)
    }
}

#[cfg(all(test, spspeech_swift, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn swift_ffi_links_and_queries_availability() {
        let backend = AppleBackend::new();
        let _available = backend.available();
    }
}
