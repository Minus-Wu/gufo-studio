use crate::gufo_manager::{now_unix_millis, GufoManager};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EngineProcessMemory {
    pub role: String,
    pub label: String,
    pub pid: Option<u32>,
    pub state: String,
    pub port: u16,
    pub working_set_bytes: u64,
    pub private_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HardwareTelemetrySnapshot {
    pub timestamp_ms: u64,
    pub ram_total_bytes: u64,
    pub ram_used_bytes: u64,
    pub ram_available_bytes: u64,
    pub ram_used_pct: f64,
    pub gpu_name: Option<String>,
    pub gpu_arch: Option<String>,
    pub gpu_compute_units: Option<u32>,
    pub is_unified_memory: bool,
    pub memory_type: Option<String>,
    pub gpu_vram_total_bytes: Option<u64>,
    pub gpu_dedicated_used_bytes: u64,
    pub gpu_shared_used_bytes: u64,
    pub gpu_utilization_pct: Option<f64>,
    pub engines: Vec<EngineProcessMemory>,
    pub engines_total_bytes: u64,
    /// `"normal"` | `"elevated"` | `"critical"`
    pub memory_pressure: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DiskCacheStats {
    pub path: String,
    pub exists: bool,
    pub total_bytes: u64,
    pub file_count: u64,
    pub dir_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ClearCacheResult {
    pub path: String,
    pub removed_files: u64,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EndpointTestResult {
    pub ok: bool,
    pub status: Option<u16>,
    pub latency_ms: u64,
    pub models_count: Option<usize>,
    pub message: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CachedGpuInventory {
    pub gpu_name: Option<String>,
    pub gpu_arch: Option<String>,
    pub gpu_compute_units: Option<u32>,
    pub is_unified_memory: bool,
    pub memory_type: Option<String>,
    pub gpu_vram_total_bytes: Option<u64>,
}

/// 解析 `gufo diagnose --json --section gpu` 輸出中的 GPU 與 UMA 記憶體靜態規格。
pub fn parse_diagnose_gpu_inventory(raw_output: &str) -> Option<CachedGpuInventory> {
    let json_start = raw_output.find('{')?;
    let val: serde_json::Value = serde_json::from_str(&raw_output[json_start..]).ok()?;
    let inv = val.get("inventory");
    let gpu = inv.and_then(|i| i.get("gpu"));
    let mem = inv.and_then(|i| i.get("memory"));

    let gpu_name = gpu
        .and_then(|g| g.get("name"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let gpu_arch = gpu
        .and_then(|g| g.get("architecture"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let gpu_compute_units = gpu
        .and_then(|g| g.get("computeUnits"))
        .and_then(|v| v.as_u64())
        .and_then(|n| u32::try_from(n).ok());
    let gpu_vram_total_bytes = gpu
        .and_then(|g| g.get("totalMemoryBytes"))
        .and_then(|v| v.as_u64())
        .filter(|&b| b > 0);
    let is_unified_memory = mem
        .and_then(|m| m.get("isUnified"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let memory_type = mem
        .and_then(|m| m.get("memoryType"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    if gpu_name.is_none() && gpu_arch.is_none() && gpu_vram_total_bytes.is_none() {
        return None;
    }

    Some(CachedGpuInventory {
        gpu_name,
        gpu_arch,
        gpu_compute_units,
        is_unified_memory,
        memory_type,
        gpu_vram_total_bytes,
    })
}

pub fn compute_memory_pressure(ram_used_pct: f64, vram_used_bytes: u64, vram_total_bytes: Option<u64>) -> &'static str {
    let vram_pct = vram_total_bytes
        .filter(|&t| t > 0)
        .map(|t| (vram_used_bytes as f64 / t as f64) * 100.0)
        .unwrap_or(0.0);
    let peak = ram_used_pct.max(vram_pct);
    if peak >= 88.0 {
        "critical"
    } else if peak >= 74.0 {
        "elevated"
    } else {
        "normal"
    }
}

/// 遞迴統計磁碟快取目錄大小、檔案數與子目錄數。
pub fn compute_dir_stats(dir: &Path) -> DiskCacheStats {
    let path_str = dir.to_string_lossy().to_string();
    if !dir.exists() {
        return DiskCacheStats {
            path: path_str,
            exists: false,
            total_bytes: 0,
            file_count: 0,
            dir_count: 0,
        };
    }

    let mut total_bytes = 0u64;
    let mut file_count = 0u64;
    let mut dir_count = 0u64;
    let mut stack = vec![dir.to_path_buf()];

    while let Some(cur) = stack.pop() {
        let Ok(entries) = fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                dir_count += 1;
                stack.push(entry.path());
            } else if ft.is_file() {
                file_count += 1;
                if let Ok(meta) = entry.metadata() {
                    total_bytes = total_bytes.saturating_add(meta.len());
                }
            }
        }
    }

    DiskCacheStats {
        path: path_str,
        exists: true,
        total_bytes,
        file_count,
        dir_count,
    }
}

/// 清空磁碟快取目錄的內容，保留目錄本身。
///
/// 拒絕空路徑、磁碟根目錄，以及包含 `data_dir` 的目錄：對話、圖庫與設定都存在那裡。
pub fn clear_cache_directory(dir: &Path, data_dir: &Path) -> Result<ClearCacheResult, String> {
    let path_str = dir.to_string_lossy().to_string();
    if dir.as_os_str().is_empty() || dir.parent().is_none() {
        return Err("拒絕清理未指定或根目錄路徑。".to_string());
    }
    if !dir.exists() {
        return Ok(ClearCacheResult {
            path: path_str,
            removed_files: 0,
            freed_bytes: 0,
        });
    }
    if !dir.is_dir() {
        return Err(format!("目標路徑並非資料夾：{}", path_str));
    }
    // 轉成實際路徑再比對，才能辨識 `..`、大小寫差異與連結
    let real_path = |p: &Path| {
        fs::canonicalize(p).map_err(|e| format!("無法確認路徑 {}：{}", p.display(), e))
    };
    if real_path(data_dir)?.starts_with(real_path(dir)?) {
        return Err(format!(
            "拒絕清理 {}：對話、圖庫與設定也存放在這裡。請先將快取目錄改為獨立的資料夾。",
            path_str
        ));
    }

    let stats_before = compute_dir_stats(dir);
    let entries = fs::read_dir(dir).map_err(|e| format!("讀取快取目錄失敗：{}", e))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("列舉快取項目失敗：{}", e))?;
        let p = entry.path();
        if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            fs::remove_dir_all(&p)
                .map_err(|e| format!("移除快取子目錄 {} 失敗：{}", p.display(), e))?;
        } else {
            fs::remove_file(&p)
                .map_err(|e| format!("移除快取檔案 {} 失敗：{}", p.display(), e))?;
        }
    }

    Ok(ClearCacheResult {
        path: path_str,
        removed_files: stats_before.file_count,
        freed_bytes: stats_before.total_bytes,
    })
}

#[cfg(windows)]
mod win_probe {
    use std::ffi::c_void;
    use std::mem::{size_of, zeroed};
    use std::ptr;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Performance::{
        PdhAddEnglishCounterW, PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW,
        PdhOpenQueryW, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE, PDH_FMT_LARGE,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_VM_READ,
    };

    const PDH_MORE_DATA_CODE: u32 = 0x8000_07D2;
    const PDH_CSTATUS_VALID_DATA: u32 = 0;
    const PDH_CSTATUS_NEW_DATA: u32 = 1;

    pub fn system_memory() -> (u64, u64) {
        unsafe {
            let mut status: MEMORYSTATUSEX = zeroed();
            status.dwLength = size_of::<MEMORYSTATUSEX>() as u32;
            if GlobalMemoryStatusEx(&mut status) != 0 {
                (status.ullTotalPhys, status.ullAvailPhys)
            } else {
                (0, 0)
            }
        }
    }

    pub fn process_memory(pid: u32) -> (u64, u64) {
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ, 0, pid);
            if handle.is_null() {
                return (0, 0);
            }
            let mut counters: PROCESS_MEMORY_COUNTERS_EX = zeroed();
            counters.cb = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            let ok = K32GetProcessMemoryInfo(
                handle,
                &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
                size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            );
            CloseHandle(handle);
            if ok != 0 {
                (counters.WorkingSetSize as u64, counters.PrivateUsage as u64)
            } else {
                (0, 0)
            }
        }
    }

    pub struct PdhGpuSampler {
        query: *mut c_void,
        dedicated_counter: *mut c_void,
        shared_counter: *mut c_void,
        util_counter: *mut c_void,
        primed: bool,
    }

    // PDH query handle 由 Mutex 保護循序存取，可安全跨執行緒傳遞
    unsafe impl Send for PdhGpuSampler {}

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    impl PdhGpuSampler {
        pub fn new() -> Option<Self> {
            unsafe {
                let mut query: *mut c_void = ptr::null_mut();
                if PdhOpenQueryW(ptr::null(), 0, &mut query) != 0 || query.is_null() {
                    return None;
                }
                let mut dedicated_counter: *mut c_void = ptr::null_mut();
                let mut shared_counter: *mut c_void = ptr::null_mut();
                let mut util_counter: *mut c_void = ptr::null_mut();

                let c1 = to_wide_null(r"\GPU Adapter Memory(*)\Dedicated Usage");
                let c2 = to_wide_null(r"\GPU Adapter Memory(*)\Shared Usage");
                let c3 = to_wide_null(r"\GPU Engine(*)\Utilization Percentage");

                let r1 = PdhAddEnglishCounterW(query, c1.as_ptr(), 0, &mut dedicated_counter);
                let r2 = PdhAddEnglishCounterW(query, c2.as_ptr(), 0, &mut shared_counter);
                let r3 = PdhAddEnglishCounterW(query, c3.as_ptr(), 0, &mut util_counter);

                if r1 != 0 && r2 != 0 && r3 != 0 {
                    PdhCloseQuery(query);
                    return None;
                }

                Some(Self {
                    query,
                    dedicated_counter,
                    shared_counter,
                    util_counter,
                    primed: false,
                })
            }
        }

        unsafe fn read_counter_array(counter: *mut c_void, fmt: u32) -> Vec<(i64, f64)> {
            if counter.is_null() {
                return Vec::new();
            }
            let mut buf_size: u32 = 0;
            let mut item_count: u32 = 0;
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    counter,
                    fmt,
                    &mut buf_size,
                    &mut item_count,
                    ptr::null_mut(),
                )
            };
            if status != PDH_MORE_DATA_CODE || buf_size == 0 || item_count == 0 {
                return Vec::new();
            }
            let u64_len = (buf_size as usize).div_ceil(8);
            let mut backing = vec![0u64; u64_len];
            let items_ptr = backing.as_mut_ptr() as *mut PDH_FMT_COUNTERVALUE_ITEM_W;
            let status2 = unsafe {
                PdhGetFormattedCounterArrayW(counter, fmt, &mut buf_size, &mut item_count, items_ptr)
            };
            if status2 != 0 {
                return Vec::new();
            }
            let slice = unsafe { std::slice::from_raw_parts(items_ptr, item_count as usize) };
            let mut vals = Vec::with_capacity(slice.len());
            for item in slice {
                let cstatus = item.FmtValue.CStatus;
                if cstatus == PDH_CSTATUS_VALID_DATA || cstatus == PDH_CSTATUS_NEW_DATA {
                    let large = unsafe { item.FmtValue.Anonymous.largeValue };
                    let dbl = unsafe { item.FmtValue.Anonymous.doubleValue };
                    vals.push((large, dbl));
                }
            }
            vals
        }

        pub fn sample(&mut self) -> (u64, u64, Option<f64>) {
            unsafe {
                if PdhCollectQueryData(self.query) != 0 {
                    return (0, 0, None);
                }
                if !self.primed {
                    std::thread::sleep(std::time::Duration::from_millis(80));
                    let _ = PdhCollectQueryData(self.query);
                    self.primed = true;
                }

                let dedicated_sum: u64 = Self::read_counter_array(self.dedicated_counter, PDH_FMT_LARGE)
                    .into_iter()
                    .map(|(v, _)| v.max(0) as u64)
                    .sum();
                let shared_sum: u64 = Self::read_counter_array(self.shared_counter, PDH_FMT_LARGE)
                    .into_iter()
                    .map(|(v, _)| v.max(0) as u64)
                    .sum();
                let util_max = Self::read_counter_array(self.util_counter, PDH_FMT_DOUBLE)
                    .into_iter()
                    .map(|(_, d)| if d.is_finite() { d.clamp(0.0, 100.0) } else { 0.0 })
                    .fold(None::<f64>, |acc, v| Some(acc.map_or(v, |m| m.max(v))));

                (dedicated_sum, shared_sum, util_max)
            }
        }
    }

    impl Drop for PdhGpuSampler {
        fn drop(&mut self) {
            unsafe {
                let _ = PdhCloseQuery(self.query);
            }
        }
    }
}

#[cfg(not(windows))]
mod win_probe {
    pub fn system_memory() -> (u64, u64) {
        (0, 0)
    }

    pub fn process_memory(_pid: u32) -> (u64, u64) {
        (0, 0)
    }

    pub struct PdhGpuSampler;
    impl PdhGpuSampler {
        pub fn new() -> Option<Self> {
            None
        }
        pub fn sample(&mut self) -> (u64, u64, Option<f64>) {
            (0, 0, None)
        }
    }
}

pub struct HardwareMonitor {
    cached_gpu: Mutex<Option<(String, CachedGpuInventory)>>,
    pdh_sampler: Arc<StdMutex<Option<win_probe::PdhGpuSampler>>>,
    http_client_strict: reqwest::Client,
    http_client_loopback_tls: reqwest::Client,
}

impl Default for HardwareMonitor {
    fn default() -> Self {
        Self::new()
    }
}

impl HardwareMonitor {
    pub fn new() -> Self {
        let strict = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_default();
        let loopback_tls = reqwest::Client::builder()
            .danger_accept_invalid_certs(true)
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap_or_default();
        Self {
            cached_gpu: Mutex::new(None),
            pdh_sampler: Arc::new(StdMutex::new(None)),
            http_client_strict: strict,
            http_client_loopback_tls: loopback_tls,
        }
    }

    async fn resolve_gpu_inventory(&self, gufo_path: &str) -> CachedGpuInventory {
        let trimmed = gufo_path.trim().to_string();
        if trimmed.is_empty() {
            return CachedGpuInventory::default();
        }
        {
            let guard = self.cached_gpu.lock().await;
            if let Some((cached_path, inv)) = guard.as_ref()
                && cached_path == &trimmed
            {
                return inv.clone();
            }
        }

        let resolved = GufoManager::resolve_path(&trimmed);
        if !resolved.exists() {
            return CachedGpuInventory::default();
        }

        let mut cmd = tokio::process::Command::new(&resolved);
        cmd.args(["diagnose", "--json", "--section", "gpu"]);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(0x0800_0000);

        let inv = match tokio::time::timeout(Duration::from_secs(4), cmd.output()).await {
            Ok(Ok(out)) => {
                let raw = format!(
                    "{}\n{}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                parse_diagnose_gpu_inventory(&raw).unwrap_or_default()
            }
            _ => CachedGpuInventory::default(),
        };

        let mut guard = self.cached_gpu.lock().await;
        *guard = Some((trimmed, inv.clone()));
        inv
    }

    pub async fn sample_telemetry(&self, manager: &GufoManager) -> HardwareTelemetrySnapshot {
        let cfg = manager.get_config().await;
        let gpu_inv = self.resolve_gpu_inventory(&cfg.gufo_path).await;
        let raw_engines = manager.get_engine_process_snapshots().await;
        let sampler_ref = self.pdh_sampler.clone();

        let (ram_total, ram_avail, dedicated, shared, util, engines) =
            tokio::task::spawn_blocking(move || {
                let (ram_total, ram_avail) = win_probe::system_memory();
                let (dedicated, shared, util) = {
                    let mut guard = sampler_ref.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.is_none() {
                        *guard = win_probe::PdhGpuSampler::new();
                    }
                    if let Some(sampler) = guard.as_mut() {
                        sampler.sample()
                    } else {
                        (0, 0, None)
                    }
                };

                let mut engine_mems = Vec::with_capacity(raw_engines.len());
                for (role, label, pid, state, port) in raw_engines {
                    let (ws, priv_bytes) = pid.map(win_probe::process_memory).unwrap_or((0, 0));
                    engine_mems.push(EngineProcessMemory {
                        role,
                        label,
                        pid,
                        state,
                        port,
                        working_set_bytes: ws,
                        private_bytes: priv_bytes,
                    });
                }
                (ram_total, ram_avail, dedicated, shared, util, engine_mems)
            })
            .await
            .unwrap_or_default();

        let ram_used = ram_total.saturating_sub(ram_avail);
        let ram_used_pct = if ram_total > 0 {
            (ram_used as f64 / ram_total as f64) * 100.0
        } else {
            0.0
        };
        let engines_total_bytes: u64 = engines
            .iter()
            .map(|e| e.private_bytes.max(e.working_set_bytes))
            .sum();
        let gpu_used_total = dedicated.saturating_add(shared);
        let pressure = compute_memory_pressure(
            ram_used_pct,
            gpu_used_total,
            gpu_inv.gpu_vram_total_bytes,
        )
        .to_string();

        HardwareTelemetrySnapshot {
            timestamp_ms: now_unix_millis(),
            ram_total_bytes: ram_total,
            ram_used_bytes: ram_used,
            ram_available_bytes: ram_avail,
            ram_used_pct,
            gpu_name: gpu_inv.gpu_name,
            gpu_arch: gpu_inv.gpu_arch,
            gpu_compute_units: gpu_inv.gpu_compute_units,
            is_unified_memory: gpu_inv.is_unified_memory,
            memory_type: gpu_inv.memory_type,
            gpu_vram_total_bytes: gpu_inv.gpu_vram_total_bytes,
            gpu_dedicated_used_bytes: dedicated,
            gpu_shared_used_bytes: shared,
            gpu_utilization_pct: util,
            engines,
            engines_total_bytes,
            memory_pressure: pressure,
        }
    }

    pub async fn test_endpoint(
        &self,
        url: String,
        api_key: Option<String>,
        use_x_api_key: bool,
    ) -> Result<EndpointTestResult, String> {
        let trimmed = url.trim();
        let parsed = reqwest::Url::parse(trimmed)
            .map_err(|e| format!("無效的端點 URL：{}", e))?;
        let scheme = parsed.scheme();
        if scheme != "http" && scheme != "https" {
            return Err("僅支援 HTTP 或 HTTPS 端點測試。".to_string());
        }
        let host = parsed.host_str().unwrap_or("");
        let is_local_or_lan = matches!(host, "127.0.0.1" | "localhost" | "::1")
            || host
                .parse::<std::net::IpAddr>()
                .map(|ip| match ip {
                    std::net::IpAddr::V4(v4) => v4.is_loopback() || v4.is_private(),
                    std::net::IpAddr::V6(v6) => v6.is_loopback(),
                })
                .unwrap_or(false);
        let client = if scheme == "https" && is_local_or_lan {
            &self.http_client_loopback_tls
        } else {
            &self.http_client_strict
        };

        let mut req = client.get(parsed);
        if let Some(key) = api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if use_x_api_key {
                req = req.header("x-api-key", key);
            } else {
                req = req.bearer_auth(key);
            }
        }

        let started = Instant::now();
        match req.send().await {
            Ok(resp) => {
                let latency_ms = started.elapsed().as_millis() as u64;
                let code = resp.status().as_u16();
                let ok = resp.status().is_success();
                let body_text = resp.text().await.unwrap_or_default();
                let models_count = serde_json::from_str::<serde_json::Value>(&body_text)
                    .ok()
                    .and_then(|v| v.get("data").and_then(|d| d.as_array()).map(|a| a.len()));
                let message = if ok {
                    match models_count {
                        Some(n) => format!("連線成功 (HTTP {}, {} ms, 偵測到 {} 個模型)", code, latency_ms, n),
                        None => format!("連線成功 (HTTP {}, {} ms)", code, latency_ms),
                    }
                } else {
                    format!("端點回應 HTTP {} ({} ms)", code, latency_ms)
                };
                Ok(EndpointTestResult {
                    ok,
                    status: Some(code),
                    latency_ms,
                    models_count,
                    message,
                })
            }
            Err(err) => Ok(EndpointTestResult {
                ok: false,
                status: None,
                latency_ms: started.elapsed().as_millis() as u64,
                models_count: None,
                message: format!("連線失敗：{}", err),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_diagnose_gpu_inventory() {
        let sample = r#"{
  "inventory": {
    "memory": {
      "totalBytes": 33982058496,
      "availableBytes": 16140189696,
      "memoryType": "LPDDR5X (Unified)",
      "isUnified": true
    },
    "gpu": {
      "name": "AMD Radeon(TM) 8060S Graphics",
      "architecture": "gfx1151",
      "computeUnits": 20,
      "totalMemoryBytes": 115822460928
    }
  }
}"#;
        let inv = parse_diagnose_gpu_inventory(sample).expect("should parse diagnose json");
        assert_eq!(inv.gpu_name.as_deref(), Some("AMD Radeon(TM) 8060S Graphics"));
        assert_eq!(inv.gpu_arch.as_deref(), Some("gfx1151"));
        assert_eq!(inv.gpu_compute_units, Some(20));
        assert!(inv.is_unified_memory);
        assert_eq!(inv.memory_type.as_deref(), Some("LPDDR5X (Unified)"));
        assert_eq!(inv.gpu_vram_total_bytes, Some(115_822_460_928));
    }

    #[test]
    fn test_compute_and_clear_cache_dir_stats() {
        let dir = std::env::temp_dir().join(format!("gufo_cache_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.bin"), vec![1u8; 1024]).unwrap();
        fs::write(dir.join("sub").join("b.bin"), vec![2u8; 2048]).unwrap();

        let stats = compute_dir_stats(&dir);
        assert!(stats.exists);
        assert_eq!(stats.file_count, 2);
        assert_eq!(stats.dir_count, 1);
        assert_eq!(stats.total_bytes, 3072);

        let cleared = clear_cache_directory(&dir, &std::env::temp_dir()).expect("clear should succeed");
        assert_eq!(cleared.removed_files, 2);
        assert_eq!(cleared.freed_bytes, 3072);
        assert!(dir.exists());

        let after = compute_dir_stats(&dir);
        assert_eq!(after.file_count, 0);
        assert_eq!(after.total_bytes, 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_clear_cache_refuses_directory_holding_user_data() {
        let parent = std::env::temp_dir().join(format!("gufo_cache_guard_{}", std::process::id()));
        let data_dir = parent.join("studio");
        let cache = data_dir.join("gufo-cache");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("block.bin"), b"x").unwrap();
        let db = data_dir.join("gufo-studio-chat.db");
        fs::write(&db, b"chat").unwrap();

        for unsafe_dir in [data_dir.clone(), data_dir.join("."), cache.join(".."), parent.clone()] {
            let err = clear_cache_directory(&unsafe_dir, &data_dir).unwrap_err();
            assert!(err.contains("拒絕清理"), "{}: {err}", unsafe_dir.display());
        }
        assert!(db.exists() && cache.join("block.bin").exists());

        assert_eq!(clear_cache_directory(&cache, &data_dir).unwrap().removed_files, 1);
        assert!(db.exists());
        let _ = fs::remove_dir_all(&parent);
    }

    #[test]
    fn test_compute_memory_pressure_levels() {
        assert_eq!(compute_memory_pressure(50.0, 20, Some(100)), "normal");
        assert_eq!(compute_memory_pressure(76.0, 20, Some(100)), "elevated");
        assert_eq!(compute_memory_pressure(50.0, 90, Some(100)), "critical");
    }

    #[test]
    fn test_sample_current_process_and_system_memory() {
        let (total, avail) = win_probe::system_memory();
        #[cfg(windows)]
        {
            assert!(total > 0);
            assert!(avail <= total);
            let (ws, priv_b) = win_probe::process_memory(std::process::id());
            assert!(ws > 0 || priv_b > 0);
        }
        #[cfg(not(windows))]
        {
            let _ = (total, avail);
        }
    }
}
