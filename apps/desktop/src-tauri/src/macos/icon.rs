//! The Dock and app-switcher icon through `NSApplication.setApplicationIconImage`.
//! Main thread only.

use crate::settings::AppIcon;
use objc2::AllocAnyThread;
use objc2_app_kit::{NSApplication, NSImage};
use objc2_foundation::NSData;

pub const SILVER_PNG: &[u8] = include_bytes!("../../icons/icon-silver.png");

pub fn set(icon: AppIcon) {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        log::warn!("app icon: not on the main thread");
        return;
    };
    let ns = NSApplication::sharedApplication(mtm);
    match icon {
        AppIcon::Default => {
            unsafe { ns.setApplicationIconImage(None) };
        }
        AppIcon::Silver => {
            let data = NSData::with_bytes(SILVER_PNG);
            if let Some(img) = NSImage::initWithData(NSImage::alloc(), &data) {
                unsafe { ns.setApplicationIconImage(Some(&img)) };
            } else {
                log::warn!("app icon: could not decode silver PNG");
            }
        }
    }
    ns.dockTile().display();
}
