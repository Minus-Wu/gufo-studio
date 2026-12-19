use rcgen::{CertificateParams, DnType, KeyPair};
use rustls_pki_types::{CertificateDer, PrivateKeyDer};
use std::collections::BTreeSet;
use std::fs;
use std::io::BufReader;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, UdpSocket};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use x509_parser::extensions::GeneralName;

pub const DEFAULT_CERT_FILENAME: &str = "gufo-studio.cert.pem";
pub const DEFAULT_KEY_FILENAME: &str = "gufo-studio.key.pem";

/// 去掉 IPv6 字面值外圍的中括號 (供 `TcpListener::bind` / `TcpStream::connect` 使用)。
pub fn strip_ipv6_brackets(host: &str) -> &str {
    let trimmed = host.trim();
    trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed)
}

/// 取得實際傳給 `gufo --host` 與本機監聽器使用的綁定位址；空字串預設回退為 `0.0.0.0`。
pub fn effective_bind_host(host: &str) -> String {
    let stripped = strip_ipv6_brackets(host);
    if stripped.is_empty() {
        "0.0.0.0".to_string()
    } else {
        stripped.to_string()
    }
}

/// 判斷是否為萬用綁定位址 (`0.0.0.0`、`::` 或空字串)。
pub fn is_wildcard_host(host: &str) -> bool {
    matches!(strip_ipv6_brackets(host), "" | "0.0.0.0" | "::")
}

/// 將綁定位址轉換為本機客戶端 (健康檢查、Chat UI、代理上游) 可連線的位址。
/// 在 Windows 上對 `0.0.0.0` 或 `::` 主動連線會失敗，必須轉成 `127.0.0.1` 或 `::1`。
pub fn connect_host(bind_host: &str) -> String {
    match strip_ipv6_brackets(bind_host) {
        "" | "0.0.0.0" => "127.0.0.1".to_string(),
        "::" => "::1".to_string(),
        other => other.to_string(),
    }
}

/// 格式化為可放入 URL 的主機字串 (IPv6 位址會加上 `[...]`)。
pub fn format_url_host(host: &str) -> String {
    let clean = strip_ipv6_brackets(host);
    if clean.contains(':') {
        format!("[{}]", clean)
    } else {
        clean.to_string()
    }
}

/// 偵測本機對外預設路由介面的區域網路 IPv4 位址 (不實際送出任何封包)。
pub fn detect_local_ipv4() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("192.0.2.1:80").ok()?;
    match socket.local_addr().ok()?.ip() {
        IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip.to_string()),
        _ => None,
    }
}

fn is_link_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// 偵測本機所有非 loopback、非 link-local 的網路介面 IP 位址。
pub fn detect_all_local_ips() -> Vec<String> {
    let mut ips = BTreeSet::new();
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            let ip = iface.ip();
            if !ip.is_loopback() && !ip.is_unspecified() && !is_link_local(ip) {
                ips.insert(ip.to_string());
            }
        }
    }
    if let Some(primary) = detect_local_ipv4() {
        ips.insert(primary);
    }
    ips.into_iter().collect()
}

/// 解析以逗號、分號或空白分隔的自訂 SAN 清單。
pub fn parse_san_list(raw: &str) -> Vec<String> {
    let mut out = BTreeSet::new();
    for part in raw.split([',', ';', ' ', '\t', '\r', '\n']) {
        let clean = strip_ipv6_brackets(part);
        if !clean.is_empty() && !is_wildcard_host(clean) {
            out.insert(clean.to_string());
        }
    }
    out.into_iter().collect()
}

pub fn default_cert_paths(base_dir: &Path) -> (PathBuf, PathBuf) {
    (
        base_dir.join(DEFAULT_CERT_FILENAME),
        base_dir.join(DEFAULT_KEY_FILENAME),
    )
}

pub(super) fn collect_san_entries(extra_sans: &[String]) -> Vec<String> {
    let mut sans = BTreeSet::new();
    sans.insert("localhost".to_string());
    sans.insert("127.0.0.1".to_string());
    sans.insert("::1".to_string());

    for ip in detect_all_local_ips() {
        sans.insert(ip);
    }

    for env_key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(name) = std::env::var(env_key) {
            let trimmed = name.trim();
            if !trimmed.is_empty() && !trimmed.contains(char::is_whitespace) {
                sans.insert(trimmed.to_string());
            }
        }
    }

    for entry in extra_sans {
        let clean = strip_ipv6_brackets(entry);
        if !clean.is_empty() && !is_wildcard_host(clean) {
            sans.insert(clean.to_string());
        }
    }

    sans.into_iter().collect()
}

/// 檢查憑證檔是否已包含所有指定的 SAN (IP 與 DNS 名稱)。
pub fn cert_contains_all_sans(cert_path: &Path, required_sans: &[String]) -> bool {
    let required: Vec<String> = required_sans
        .iter()
        .map(|s| strip_ipv6_brackets(s))
        .filter(|s| !s.is_empty() && !is_wildcard_host(s))
        .map(|s| match s.parse::<IpAddr>() {
            Ok(ip) => ip.to_string(),
            Err(_) => s.to_ascii_lowercase(),
        })
        .collect();
    if required.is_empty() {
        return true;
    }

    let Ok(cert_bytes) = fs::read(cert_path) else {
        return false;
    };
    let mut reader = BufReader::new(cert_bytes.as_slice());
    let Some(Ok(first_cert)) = rustls_pemfile::certs(&mut reader).next() else {
        return false;
    };
    let Ok((_, parsed)) = x509_parser::parse_x509_certificate(first_cert.as_ref()) else {
        return false;
    };
    let Ok(Some(san_ext)) = parsed.subject_alternative_name() else {
        return false;
    };

    let mut present = BTreeSet::new();
    for name in &san_ext.value.general_names {
        match name {
            GeneralName::DNSName(dns) => {
                present.insert(dns.to_ascii_lowercase());
            }
            GeneralName::IPAddress(bytes) => {
                if let Ok(octets) = <[u8; 4]>::try_from(*bytes) {
                    present.insert(IpAddr::V4(Ipv4Addr::from(octets)).to_string());
                } else if let Ok(octets) = <[u8; 16]>::try_from(*bytes) {
                    present.insert(IpAddr::V6(Ipv6Addr::from(octets)).to_string());
                }
            }
            _ => {}
        }
    }

    required.iter().all(|req| present.contains(req))
}

/// 檢查憑證檔是否在目前時間有效，且距離過期尚餘至少 `min_remaining_secs` 秒。
pub fn cert_is_valid_with_margin(cert_path: &Path, min_remaining_secs: i64) -> bool {
    let Ok(cert_bytes) = fs::read(cert_path) else {
        return false;
    };
    let mut reader = BufReader::new(cert_bytes.as_slice());
    let Some(Ok(first_cert)) = rustls_pemfile::certs(&mut reader).next() else {
        return false;
    };
    let Ok((_, parsed)) = x509_parser::parse_x509_certificate(first_cert.as_ref()) else {
        return false;
    };
    let Ok(now_dur) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
        return false;
    };
    let now = now_dur.as_secs() as i64;
    let validity = parsed.validity();
    let not_before = validity.not_before.timestamp();
    let not_after = validity.not_after.timestamp();
    not_before <= now && not_after >= now.saturating_add(min_remaining_secs)
}

/// 產生自簽 TLS 憑證與私鑰並寫入指定路徑。
pub fn generate_self_signed_cert_files(
    cert_path: &Path,
    key_path: &Path,
    extra_sans: &[String],
) -> Result<(), String> {
    let sans = collect_san_entries(extra_sans);
    let mut params = CertificateParams::new(sans)
        .map_err(|e| format!("建立自簽憑證參數失敗: {}", e))?;
    params
        .distinguished_name
        .push(DnType::CommonName, "Gufo Studio Local HTTPS");

    let signing_key = KeyPair::generate().map_err(|e| format!("產生 TLS 金鑰失敗: {}", e))?;
    let cert = params
        .self_signed(&signing_key)
        .map_err(|e| format!("簽署自簽憑證失敗: {}", e))?;

    if let Some(parent) = cert_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("建立憑證目錄 {} 失敗: {}", parent.display(), e))?;
    }
    if let Some(parent) = key_path.parent().filter(|p| !p.as_os_str().is_empty()) {
        fs::create_dir_all(parent)
            .map_err(|e| format!("建立私鑰目錄 {} 失敗: {}", parent.display(), e))?;
    }

    fs::write(cert_path, cert.pem())
        .map_err(|e| format!("寫入憑證檔 {} 失敗: {}", cert_path.display(), e))?;
    fs::write(key_path, signing_key.serialize_pem())
        .map_err(|e| format!("寫入私鑰檔 {} 失敗: {}", key_path.display(), e))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(key_path, fs::Permissions::from_mode(0o600));
    }

    Ok(())
}

pub fn load_rustls_server_config(
    cert_path: &Path,
    key_path: &Path,
) -> Result<Arc<rustls::ServerConfig>, String> {
    let cert_bytes = fs::read(cert_path)
        .map_err(|e| format!("讀取 HTTPS 憑證檔 {} 失敗: {}", cert_path.display(), e))?;
    let key_bytes = fs::read(key_path)
        .map_err(|e| format!("讀取 HTTPS 私鑰檔 {} 失敗: {}", key_path.display(), e))?;

    let mut cert_reader = BufReader::new(cert_bytes.as_slice());
    let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut cert_reader)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("解析 HTTPS 憑證 PEM {} 失敗: {}", cert_path.display(), e))?;
    if certs.is_empty() {
        return Err(format!("HTTPS 憑證檔 {} 未包含有效的憑證內容", cert_path.display()));
    }

    let mut key_reader = BufReader::new(key_bytes.as_slice());
    let key: PrivateKeyDer<'static> = rustls_pemfile::private_key(&mut key_reader)
        .map_err(|e| format!("解析 HTTPS 私鑰 PEM {} 失敗: {}", key_path.display(), e))?
        .ok_or_else(|| format!("HTTPS 私鑰檔 {} 未包含有效的私鑰內容", key_path.display()))?;

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("初始化 TLS 協定版本失敗: {}", e))?
        .with_no_client_auth()
        .with_single_cert(certs, key)
        .map_err(|e| format!("載入 TLS 憑證或私鑰失敗: {}", e))?;

    // 底層 Gufo 伺服器為 HTTP/1.1，固定協商 http/1.1 避免客戶端嘗試 HTTP/2 造成不相容
    config.alpn_protocols = vec![b"http/1.1".to_vec()];

    Ok(Arc::new(config))
}

pub struct PreparedTls {
    pub server_config: Arc<rustls::ServerConfig>,
    pub cert_path: PathBuf,
    pub key_path: PathBuf,
    pub auto_generated: bool,
    pub newly_created: bool,
}

/// 解析自訂 TLS 憑證，或在未指定時載入/自動建立本機自簽憑證。
pub fn prepare_tls_server_config<F>(
    cert_path_cfg: &str,
    key_path_cfg: &str,
    default_dir: &Path,
    extra_sans: &[String],
    resolve_path: F,
) -> Result<PreparedTls, String>
where
    F: Fn(&str) -> PathBuf,
{
    let cert_trimmed = cert_path_cfg.trim();
    let key_trimmed = key_path_cfg.trim();

    if cert_trimmed.is_empty() != key_trimmed.is_empty() {
        return Err(
            "請同時指定 HTTPS 憑證檔 (Cert) 與私鑰檔 (Key)，或兩者皆留空以自動產生自簽憑證。"
                .to_string(),
        );
    }

    if !cert_trimmed.is_empty() {
        let cert_path = resolve_path(cert_trimmed);
        let key_path = resolve_path(key_trimmed);
        if !cert_path.exists() {
            return Err(format!("找不到 HTTPS 憑證檔案：{}", cert_path.display()));
        }
        if !key_path.exists() {
            return Err(format!("找不到 HTTPS 私鑰檔案：{}", key_path.display()));
        }
        let server_config = load_rustls_server_config(&cert_path, &key_path)?;
        return Ok(PreparedTls {
            server_config,
            cert_path,
            key_path,
            auto_generated: false,
            newly_created: false,
        });
    }

    let (cert_path, key_path) = default_cert_paths(default_dir);
    let mut newly_created = false;

    const MIN_CERT_REMAINING_SECS: i64 = 7 * 86400;
    let existing = if cert_path.exists()
        && key_path.exists()
        && cert_contains_all_sans(&cert_path, extra_sans)
        && cert_is_valid_with_margin(&cert_path, MIN_CERT_REMAINING_SECS)
    {
        load_rustls_server_config(&cert_path, &key_path).ok()
    } else {
        None
    };

    let server_config = match existing {
        Some(cfg) => cfg,
        None => {
            generate_self_signed_cert_files(&cert_path, &key_path, extra_sans)?;
            newly_created = true;
            load_rustls_server_config(&cert_path, &key_path)?
        }
    };

    Ok(PreparedTls {
        server_config,
        cert_path,
        key_path,
        auto_generated: true,
        newly_created,
    })
}
