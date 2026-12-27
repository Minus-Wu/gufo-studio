//! Windows 工作列／Alt+Tab／Win+Tab 縮圖預覽隱私保護。
//!
//! 視窗位於受密碼保護的環境期間，啟用 DWM `DWMWA_FORCE_ICONIC_REPRESENTATION` 與
//! `DWMWA_HAS_ICONIC_BITMAP` 並禁止 Peek，改以靜態鎖定佔位圖回應 DWM 縮圖請求。
//! 如此一來，即使使用者按下最小化或隱藏至系統匣，Windows 也不會在工作列預覽中
//! 凍結最小化前的敏感畫面。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};

/// 取消隱藏預覽前的延遲毫秒數，確保前端已完成切換並重繪為公開環境或密碼遮罩畫面。
const UNHIDE_DELAY_MS: u64 = 250;

/// 追蹤主視窗目前是否已切換為鎖定縮圖預覽，以及取消延遲還原的序號。
pub struct PreviewPrivacyController {
    hidden: AtomicBool,
    unhide_ticket: AtomicU64,
}

impl Default for PreviewPrivacyController {
    fn default() -> Self {
        Self::new()
    }
}

impl PreviewPrivacyController {
    pub fn new() -> Self {
        Self {
            hidden: AtomicBool::new(false),
            unhide_ticket: AtomicU64::new(0),
        }
    }

    pub fn is_hidden(&self) -> bool {
        self.hidden.load(Ordering::SeqCst)
    }

    pub fn set_hidden(&self, hidden: bool) {
        self.hidden.store(hidden, Ordering::SeqCst);
    }

    pub fn next_unhide_ticket(&self) -> u64 {
        self.unhide_ticket.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn current_unhide_ticket(&self) -> u64 {
        self.unhide_ticket.load(Ordering::SeqCst)
    }
}

/// 判斷是否應該隱藏視窗即時預覽。
///
/// 只要目前環境有密碼保護就必須隱藏；
/// 視窗已最小化或隱藏至系統匣時維持原本狀態，避免 DWM 露出最小化當下凍結的舊畫面。
pub fn should_hide_preview(
    active_has_password: bool,
    window_hidden_or_minimized: bool,
    currently_hidden: bool,
) -> bool {
    if active_has_password {
        true
    } else if window_hidden_or_minimized {
        currently_hidden
    } else {
        false
    }
}

/// 在不超過 `(max_w, max_h)` 的前提下，計算等比例 16:10 縮圖尺寸。
pub fn compute_thumbnail_size(max_w: u32, max_h: u32) -> (u32, u32) {
    let mw = max_w.max(1);
    let mh = max_h.max(1);
    // 目標比例 16:10
    if mw.saturating_mul(10) <= mh.saturating_mul(16) {
        let h = ((mw as u64 * 10) / 16).max(1) as u32;
        (mw, h.min(mh))
    } else {
        let w = ((mh as u64 * 16) / 10).max(1) as u32;
        (w.min(mw), mh)
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
fn clamp_live_preview_size(width: u32, height: u32) -> (u32, u32) {
    const MAX_W: u32 = 1920;
    const MAX_H: u32 = 1080;
    if width == 0 || height == 0 {
        return (320, 200);
    }
    let scale = f64::min(
        1.0,
        f64::min(MAX_W as f64 / width as f64, MAX_H as f64 / height as f64),
    );
    let w = ((width as f64 * scale).round() as u32).clamp(1, MAX_W);
    let h = ((height as f64 * scale).round() as u32).clamp(1, MAX_H);
    (w, h)
}

/// 繪製 32 位元不透明 top-down BGRA 鎖定佔位圖（深色底、細邊框與置中琥珀色鎖頭）。
pub fn render_locked_preview_bgra(width: u32, height: u32) -> Vec<u8> {
    let w = width.max(1) as usize;
    let h = height.max(1) as usize;
    let mut buf = vec![0u8; w * h * 4];

    // BGRA 顏色常數
    const BG: [u8; 4] = [0x27, 0x18, 0x11, 0xFF]; // #111827
    const BORDER: [u8; 4] = [0x37, 0x29, 0x1F, 0xFF]; // #1f2937
    const AMBER: [u8; 4] = [0x0B, 0x9E, 0xF5, 0xFF]; // #f59e0b

    for y in 0..h {
        let on_y_border = h >= 4 && (y == 0 || y == h - 1);
        for x in 0..w {
            let on_x_border = w >= 4 && (x == 0 || x == w - 1);
            let px = if on_y_border || on_x_border {
                BORDER
            } else {
                BG
            };
            let idx = (y * w + x) * 4;
            buf[idx..idx + 4].copy_from_slice(&px);
        }
    }

    let min_dim = w.min(h) as f64;
    if min_dim < 8.0 {
        return buf;
    }

    let size = (min_dim * 0.34).clamp(8.0, 128.0);
    let cx = w as f64 * 0.5;
    let cy = h as f64 * 0.5 + size * 0.12;

    // 鎖身（圓角矩形）
    let body_w = size * 0.84;
    let body_h = size * 0.62;
    let body_left = cx - body_w * 0.5;
    let body_right = cx + body_w * 0.5;
    let body_top = cy - body_h * 0.42;
    let body_bottom = body_top + body_h;
    let radius = (size * 0.12).max(1.0);

    // 鎖環（半圓拱 + 雙柱）
    let shackle_outer_r = body_w * 0.31;
    let shackle_thick = (size * 0.11).max(1.5);
    let shackle_inner_r = (shackle_outer_r - shackle_thick).max(0.5);
    let shackle_center_y = body_top - size * 0.14;

    // 鑰匙孔（圓孔 + 下方短槽）
    let hole_r = (size * 0.085).max(1.0);
    let hole_cy = body_top + body_h * 0.40;
    let slot_half_w = (size * 0.042).max(0.75);
    let slot_bottom = body_top + body_h * 0.72;

    let set_pixel = |buf: &mut [u8], x: usize, y: usize, color: [u8; 4]| {
        let idx = (y * w + x) * 4;
        buf[idx..idx + 4].copy_from_slice(&color);
    };

    for y in 0..h {
        let py = y as f64 + 0.5;
        for x in 0..w {
            let px = x as f64 + 0.5;

            // 檢查是否在鎖身圓角矩形內
            let in_body = if px >= body_left && px <= body_right && py >= body_top && py <= body_bottom
            {
                let dx = if px < body_left + radius {
                    body_left + radius - px
                } else if px > body_right - radius {
                    px - (body_right - radius)
                } else {
                    0.0
                };
                let dy = if py < body_top + radius {
                    body_top + radius - py
                } else if py > body_bottom - radius {
                    py - (body_bottom - radius)
                } else {
                    0.0
                };
                dx * dx + dy * dy <= radius * radius
            } else {
                false
            };

            if in_body {
                let hdx = px - cx;
                let hdy = py - hole_cy;
                let in_hole = hdx * hdx + hdy * hdy <= hole_r * hole_r
                    || (py >= hole_cy && py <= slot_bottom && hdx.abs() <= slot_half_w);
                if !in_hole {
                    set_pixel(&mut buf, x, y, AMBER);
                }
                continue;
            }

            // 檢查是否在鎖環內（上半拱與垂直柱腳）
            let sdx = (px - cx).abs();
            let in_arch = if py <= shackle_center_y {
                let sdy = py - shackle_center_y;
                let dist_sq = sdx * sdx + sdy * sdy;
                dist_sq <= shackle_outer_r * shackle_outer_r
                    && dist_sq >= shackle_inner_r * shackle_inner_r
            } else if py <= body_top + 1.0 {
                sdx <= shackle_outer_r && sdx >= shackle_inner_r
            } else {
                false
            };

            if in_arch {
                set_pixel(&mut buf, x, y, AMBER);
            }
        }
    }

    buf
}

#[cfg(windows)]
mod platform {
    use super::{clamp_live_preview_size, compute_thumbnail_size, render_locked_preview_bgra};
    use std::ffi::c_void;
    use tauri::WebviewWindow;
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Dwm::{
        DWMWA_DISALLOW_PEEK, DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP,
        DwmInvalidateIconicBitmaps, DwmSetIconicLivePreviewBitmap, DwmSetIconicThumbnail,
        DwmSetWindowAttribute,
    };
    use windows_sys::Win32::Graphics::Gdi::{
        BI_RGB, BITMAPINFO, BITMAPINFOHEADER, CreateDIBSection, DIB_RGB_COLORS, DeleteObject,
        HBITMAP,
    };
    use windows_sys::Win32::UI::Shell::{
        DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetClientRect, WM_DWMSENDICONICLIVEPREVIEWBITMAP, WM_DWMSENDICONICTHUMBNAIL, WM_NCDESTROY,
    };

    const PREVIEW_SUBCLASS_ID: usize = 0x4755_464F;

    unsafe fn create_bgra_hbitmap(width: u32, height: u32) -> HBITMAP {
        let pixels = render_locked_preview_bgra(width, height);
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                // 負高度代表 top-down DIB，符合像素陣列由上而下排列
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: pixels.len() as u32,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [unsafe { std::mem::zeroed() }],
        };
        let mut bits_ptr: *mut c_void = std::ptr::null_mut();
        let hbmp = unsafe {
            CreateDIBSection(
                std::ptr::null_mut(),
                &bmi,
                DIB_RGB_COLORS,
                &mut bits_ptr,
                std::ptr::null_mut(),
                0,
            )
        };
        if hbmp.is_null() || bits_ptr.is_null() {
            if !hbmp.is_null() {
                unsafe {
                    DeleteObject(hbmp);
                }
            }
            return std::ptr::null_mut();
        }
        unsafe {
            std::ptr::copy_nonoverlapping(pixels.as_ptr(), bits_ptr.cast::<u8>(), pixels.len());
        }
        hbmp
    }

    unsafe extern "system" fn preview_subclass_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _uid_subclass: usize,
        _dw_ref_data: usize,
    ) -> LRESULT {
        match msg {
            WM_DWMSENDICONICTHUMBNAIL => {
                let raw = lparam as usize;
                let max_w = ((raw >> 16) & 0xFFFF) as u32;
                let max_h = (raw & 0xFFFF) as u32;
                let (w, h) = compute_thumbnail_size(max_w, max_h);
                unsafe {
                    let hbmp = create_bgra_hbitmap(w, h);
                    if !hbmp.is_null() {
                        let _ = DwmSetIconicThumbnail(hwnd, hbmp, 0);
                        let _ = DeleteObject(hbmp);
                    }
                }
                0
            }
            WM_DWMSENDICONICLIVEPREVIEWBITMAP => {
                let mut rect = RECT {
                    left: 0,
                    top: 0,
                    right: 0,
                    bottom: 0,
                };
                let ok = unsafe { GetClientRect(hwnd, &mut rect) };
                let (raw_w, raw_h) = if ok != 0 {
                    (
                        (rect.right - rect.left).max(0) as u32,
                        (rect.bottom - rect.top).max(0) as u32,
                    )
                } else {
                    (0, 0)
                };
                let (w, h) = clamp_live_preview_size(raw_w, raw_h);
                unsafe {
                    let hbmp = create_bgra_hbitmap(w, h);
                    if !hbmp.is_null() {
                        let _ = DwmSetIconicLivePreviewBitmap(hwnd, hbmp, std::ptr::null(), 0);
                        let _ = DeleteObject(hbmp);
                    }
                }
                0
            }
            WM_NCDESTROY => unsafe {
                let _ = RemoveWindowSubclass(hwnd, Some(preview_subclass_proc), PREVIEW_SUBCLASS_ID);
                DefSubclassProc(hwnd, msg, wparam, lparam)
            },
            _ => unsafe { DefSubclassProc(hwnd, msg, wparam, lparam) },
        }
    }

    pub fn install_window_preview_guard(window: &WebviewWindow) {
        let Ok(raw_hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = raw_hwnd.0 as HWND;
        unsafe {
            let _ = SetWindowSubclass(hwnd, Some(preview_subclass_proc), PREVIEW_SUBCLASS_ID, 0);
        }
    }

    pub fn apply_dwm_preview_hidden(window: &WebviewWindow, hidden: bool) {
        let Ok(raw_hwnd) = window.hwnd() else {
            return;
        };
        let hwnd = raw_hwnd.0 as HWND;
        let flag: i32 = i32::from(hidden);
        let flag_ptr = (&flag as *const i32).cast::<c_void>();
        let flag_size = std::mem::size_of::<i32>() as u32;
        unsafe {
            if hidden {
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_HAS_ICONIC_BITMAP as u32,
                    flag_ptr,
                    flag_size,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_FORCE_ICONIC_REPRESENTATION as u32,
                    flag_ptr,
                    flag_size,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_DISALLOW_PEEK as u32,
                    flag_ptr,
                    flag_size,
                );
                let _ = DwmInvalidateIconicBitmaps(hwnd);
            } else {
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_DISALLOW_PEEK as u32,
                    flag_ptr,
                    flag_size,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_FORCE_ICONIC_REPRESENTATION as u32,
                    flag_ptr,
                    flag_size,
                );
                let _ = DwmSetWindowAttribute(
                    hwnd,
                    DWMWA_HAS_ICONIC_BITMAP as u32,
                    flag_ptr,
                    flag_size,
                );
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use tauri::WebviewWindow;

    pub fn install_window_preview_guard(_window: &WebviewWindow) {}

    pub fn apply_dwm_preview_hidden(_window: &WebviewWindow, _hidden: bool) {}
}

pub use platform::install_window_preview_guard;

fn is_window_hidden_or_minimized(window: &WebviewWindow) -> bool {
    window.is_minimized().unwrap_or(false) || !window.is_visible().unwrap_or(true)
}

/// 依目前環境密碼保護與視窗可見狀態同步 DWM 縮圖預覽保護。
///
/// 進入隱藏狀態立即生效；解除隱藏則延遲 250ms 並重新檢查狀態，
/// 讓前端完成退回「公開」環境或遮罩繪製，且避免在最小化期間恢復即時縮圖。
pub fn sync_window_preview_privacy(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let state = app.state::<crate::AppState>();
    let active_has_password = state.environments.active_has_password();
    let currently_hidden = state.preview_privacy.is_hidden();
    let hidden_or_minimized = is_window_hidden_or_minimized(&window);
    let target = should_hide_preview(active_has_password, hidden_or_minimized, currently_hidden);

    if target {
        // 取消任何等待中的延遲解除任務
        state.preview_privacy.next_unhide_ticket();
        if !currently_hidden {
            state.preview_privacy.set_hidden(true);
            let win = window.clone();
            let _ = window.run_on_main_thread(move || {
                platform::apply_dwm_preview_hidden(&win, true);
            });
        }
    } else if currently_hidden {
        let ticket = state.preview_privacy.next_unhide_ticket();
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(UNHIDE_DELAY_MS)).await;
            let Some(win) = app_clone.get_webview_window("main") else {
                return;
            };
            let st = app_clone.state::<crate::AppState>();
            if st.preview_privacy.current_unhide_ticket() != ticket {
                return;
            }
            if st.environments.active_has_password() || is_window_hidden_or_minimized(&win) {
                return;
            }
            st.preview_privacy.set_hidden(false);
            let win_main = win.clone();
            let _ = win.run_on_main_thread(move || {
                platform::apply_dwm_preview_hidden(&win_main, false);
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_should_hide_preview_matrix() {
        // 有密碼保護的環境一律隱藏預覽
        assert!(should_hide_preview(true, false, false));
        assert!(should_hide_preview(true, false, true));
        assert!(should_hide_preview(true, true, false));
        assert!(should_hide_preview(true, true, true));

        // 無密碼保護但視窗仍處於最小化／系統匣時，維持原狀態以免露出凍結畫面
        assert!(!should_hide_preview(false, true, false));
        assert!(should_hide_preview(false, true, true));

        // 無密碼保護且視窗可見時才允許恢復即時預覽
        assert!(!should_hide_preview(false, false, false));
        assert!(!should_hide_preview(false, false, true));
    }

    #[test]
    fn test_compute_thumbnail_size_bounds_and_aspect() {
        assert_eq!(compute_thumbnail_size(200, 200), (200, 125));
        assert_eq!(compute_thumbnail_size(320, 100), (160, 100));
        assert_eq!(compute_thumbnail_size(0, 0), (1, 1));
        for (mw, mh) in [(1, 1), (10, 5), (5, 10), (199, 120), (400, 250)] {
            let (w, h) = compute_thumbnail_size(mw, mh);
            assert!(w >= 1 && w <= mw.max(1));
            assert!(h >= 1 && h <= mh.max(1));
        }
    }

    #[test]
    fn test_clamp_live_preview_size() {
        assert_eq!(clamp_live_preview_size(0, 0), (320, 200));
        assert_eq!(clamp_live_preview_size(1280, 800), (1280, 800));
        let (w, h) = clamp_live_preview_size(3840, 2160);
        assert!(w <= 1920 && h <= 1080);
        assert!(w >= 1 && h >= 1);
    }

    #[test]
    fn test_render_locked_preview_bgra_opaque_and_draws_lock() {
        let tiny = render_locked_preview_bgra(1, 1);
        assert_eq!(tiny.len(), 4);
        assert_eq!(tiny[3], 0xFF);

        let w = 160;
        let h = 100;
        let buf = render_locked_preview_bgra(w, h);
        assert_eq!(buf.len(), (w * h * 4) as usize);

        let mut amber_count = 0usize;
        for chunk in buf.as_chunks::<4>().0 {
            assert_eq!(chunk[3], 0xFF);
            if *chunk == [0x0B, 0x9E, 0xF5, 0xFF] {
                amber_count += 1;
            }
        }
        assert!(amber_count > 100, "expected padlock emblem pixels, got {}", amber_count);
    }
}
