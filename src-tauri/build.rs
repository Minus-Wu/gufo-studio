fn main() {
    tauri_build::build();

    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc")
    {
        // `tauri_build::build()` 僅將 Common Controls v6 Manifest 連結至 `[[bin]]`，
        // 延遲載入 comctl32.dll 可避免單元測試執行檔於 PE 載入階段因 `TaskDialogIndirect` 失敗，
        // 同時不與 `gufo-studio.exe` 的 `resource.lib` Manifest 產生重複資源衝突。
        println!("cargo:rustc-link-lib=delayimp");
        println!("cargo:rustc-link-arg=/DELAYLOAD:comctl32.dll");
        println!("cargo:rustc-link-arg=/IGNORE:4199");
    }
}
