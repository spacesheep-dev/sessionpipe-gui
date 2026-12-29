// SPDX-License-Identifier: Apache-2.0
//! Defense-in-depth caller check for the `speech` plugin: only the `main` webview
//! showing the bundled app origin (or `dev_url` in debug builds).

pub fn origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    (!scheme.is_empty() && !authority.is_empty() && !authority.contains('@')).then(|| {
        format!(
            "{}://{}",
            scheme.to_ascii_lowercase(),
            authority.to_ascii_lowercase()
        )
    })
}

pub const BUNDLED: [&str; 3] = [
    "tauri://localhost",
    "http://tauri.localhost",
    "https://tauri.localhost",
];

pub fn allowed(label: &str, url: &str, dev_url: Option<&str>, debug: bool) -> Result<(), String> {
    if label != "main" {
        return Err("only the app's main window can use speech recognition".into());
    }
    let here = origin(url)
        .ok_or_else(|| "only the app's own page can use speech recognition".to_string())?;
    if BUNDLED.contains(&here.as_str()) {
        return Ok(());
    }
    if debug && dev_url.and_then(origin).is_some_and(|d| d == here) {
        return Ok(());
    }
    Err(format!("{here} can't reach speech recognition"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_main_window_only() {
        assert!(allowed("main", "tauri://localhost/index.html", None, false).is_ok());
        assert!(allowed("main", "tauri://localhost/s/claude/abc?x=1#y", None, false).is_ok());
        assert!(allowed("main", "http://tauri.localhost/", None, false).is_ok());
        assert!(allowed("main", "https://tauri.localhost/", None, false).is_ok());
        assert!(allowed("view-canvas", "tauri://localhost/", None, false).is_err());

        for url in [
            "http://127.0.0.1:7373/",
            "https://studio-mac.local:7373/",
            "tauri://localhost.evil.example/",
            "tauri://evil/",
            "file:///Users/x/index.html",
            "about:blank",
            "rx://localhost/abc/api",
        ] {
            assert!(allowed("main", url, None, false).is_err(), "{url}");
        }
    }

    #[test]
    fn dev_server_in_debug_builds_only() {
        let dev = Some("http://127.0.0.1:7812/");
        assert!(allowed("main", "http://127.0.0.1:7812/settings", dev, true).is_ok());
        assert!(allowed("main", "http://127.0.0.1:7812/settings", dev, false).is_err());
        assert!(allowed("main", "http://127.0.0.1:7813/", dev, true).is_err());
        assert!(allowed("main", "http://127.0.0.1:7812/", None, true).is_err());
    }
}
