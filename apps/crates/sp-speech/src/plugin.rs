// SPDX-License-Identifier: Apache-2.0
//! Tauri plugin `speech`: `plugin:speech|status`, `start`, `stop`, and `abort`.

use crate::apple::default_backend;
use crate::{caller, EventSink, SpeechController, SpeechEvent, SpeechStatus};
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Manager, Runtime, State, Webview};

struct Shared {
    controller: SpeechController,
    dev_url: Option<String>,
}

struct ChannelSink(Channel<SpeechEvent>);

impl EventSink for ChannelSink {
    fn send(&self, event: SpeechEvent) {
        if let Err(err) = self.0.send(event) {
            log::debug!("speech event channel closed: {err}");
        }
    }
}

fn gate<R: Runtime>(webview: &Webview<R>, state: &Shared) -> Result<(), String> {
    let url = webview.url().map(|u| u.to_string()).unwrap_or_default();
    caller::allowed(
        webview.label(),
        &url,
        state.dev_url.as_deref(),
        cfg!(debug_assertions),
    )
}

#[tauri::command]
fn status<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Shared>,
) -> Result<SpeechStatus, String> {
    gate(&webview, &state)?;
    Ok(state.controller.status())
}

#[tauri::command]
fn start<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Shared>,
    lang: Option<String>,
    on_event: Channel<SpeechEvent>,
) -> Result<u64, String> {
    gate(&webview, &state)?;
    let sink: Arc<dyn EventSink> = Arc::new(ChannelSink(on_event));
    state
        .controller
        .start(lang.as_deref(), sink)
        .map_err(|code| code.as_str().to_string())
}

#[tauri::command]
fn stop<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Shared>,
    run_id: u64,
) -> Result<(), String> {
    gate(&webview, &state)?;
    state.controller.stop(run_id);
    Ok(())
}

#[tauri::command]
fn abort<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Shared>,
    run_id: u64,
) -> Result<(), String> {
    gate(&webview, &state)?;
    state.controller.abort(run_id);
    Ok(())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("speech")
        .invoke_handler(tauri::generate_handler![status, start, stop, abort])
        .setup(|app, _api| {
            let dev_url = app.config().build.dev_url.as_ref().map(|u| u.to_string());
            app.manage(Shared {
                controller: SpeechController::new(default_backend()),
                dev_url,
            });
            Ok(())
        })
        .build()
}
