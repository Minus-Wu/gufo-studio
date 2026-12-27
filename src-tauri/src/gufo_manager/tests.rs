use super::*;
use super::metrics::is_listening_line;
use super::runtime::*;
use super::sidecars::prepare_sidecar;
use std::path::Path;
use std::time::Duration;
use tokio::process::{Child, Command};

#[tokio::test]
async fn test_default_config() {
    let config = GufoServerConfig::default();
    assert_eq!(config.port, 12223);
    assert_eq!(config.host, "0.0.0.0");
    assert!(config.https_enabled);
    assert_eq!(config.https_port, 12443);
    assert_eq!(config.https_cert_path, "");
    assert_eq!(config.https_key_path, "");
    assert_eq!(config.https_sans, "");
    assert_eq!(config.context, 131072);
    assert_eq!(config.sessions, 2);
    assert_eq!(config.served_model_name, "flash-next");
    assert_eq!(config.think, "off");
    assert_eq!(config.temperature, 0.0);
    assert_eq!(config.speculative, "mtp");
    assert_eq!(config.mtp_policy, "survival");
    assert!(config.prompt_lookup);
    assert_eq!(config.api_key, "");
    assert!(config.auto_open_gui);
    assert!(!config.auto_start_server);
    assert_eq!(config.max_tokens, 32768);
    assert_eq!(config.mtp_draft_vocab, "full");
    assert!(config.cache_disk);

    // 預設路徑應為相對工作目錄，不應寫死 D:\Agents 或 D:\Models
    assert!(!config.gufo_path.starts_with(r"D:\Agents\gufo"));
    assert!(!config.model_path.starts_with(r"D:\Models\GGUF"));
}

/// 前端的 defaultConfig.test.ts 比對同一份檔案，兩邊的預設值才不會各自改變。
#[test]
fn test_default_config_matches_shared_fixture() {
    use serde_json::Value;
    let expected: Value =
        serde_json::from_str(include_str!("../../../src/store/__tests__/default-config.json")).unwrap();
    // 經過字串再解析，數值的表示方式才會與檔案相同
    let text = serde_json::to_string(&GufoServerConfig::default()).unwrap();
    let mut actual: Value = serde_json::from_str(&text).unwrap();
    // 這些路徑取決於電腦上的檔案，只比對欄位是否存在
    for key in ["gufo_path", "model_path", "mtp_path", "vision_path"] {
        assert!(actual[key].is_string(), "{key}");
        actual[key] = expected[key].clone();
    }
    assert_eq!(actual, expected);
}

#[test]
fn test_legacy_config_json_gets_new_defaults() {
    let legacy = r#"{"gufo_path":"gufo.exe","model_path":"m.gguf","mtp_path":"","vision_path":"",
        "served_model_name":"x","host":"127.0.0.1","port":9000,"context":32768,"sessions":1,
        "max_request_bytes":1,"max_output_bytes":1,"think":"on","temperature":0.7,
        "speculative":"mtp","mtp_policy":"length","prompt_lookup":false}"#;
    let cfg: GufoServerConfig = serde_json::from_str(legacy).unwrap();
    assert_eq!(cfg.port, 9000);
    assert_eq!(cfg.think, "on");
    assert!(cfg.auto_open_gui);
    assert_eq!(cfg.max_tokens, 32768);
    assert!(cfg.cache_disk);
    assert_eq!(cfg.cache_disk_dir, "gufo-cache");
    // 舊設定檔沿用原本寫死的位置，升級後仍找得到模型
    assert_eq!(cfg.models_root, r"D:\Models");
    assert!(cfg.https_enabled);
    assert_eq!(cfg.https_port, 12443);
    assert_eq!(cfg.yarn_mode, "auto");
    assert_eq!(cfg.model_family, "qwen3.8-flash-next");
    assert_eq!(cfg.reasoning_effort, "auto");
    assert_eq!(cfg.reasoning_budget, -1);
    assert_eq!(cfg.preserve_thinking, "auto");
    assert!(cfg.dspark_path.is_empty());
    assert!(cfg.extra_args.is_empty());
    assert!(cfg.model_profiles.is_empty());
}

#[test]
fn test_build_args_official_gufo_cli_and_yarn() {
    let mut cfg = GufoServerConfig {
        api_key: "sk-gufo-secret".to_string(),
        draft_tokens: 5,
        mtp_draft_vocab: "latin".to_string(),
        prefill_chunk: 1024,
        cache_disk_bytes: 1 << 30,
        ..Default::default()
    };
    let args = build_args(
        &cfg,
        Path::new("model.gguf"),
        Some(SpeculativeArg::Mtp(Path::new("mtp.gguf"))),
        None,
        Some(Path::new("cache dir")),
    );
    let joined = args.join(" ");
    for expected in [
        "--host 127.0.0.1",
        "--max-tokens 32768",
        "--speculative mtp --mtp-model mtp.gguf",
        "--cache-disk cache dir",
        "--cache-disk-bytes 1073741824",
    ] {
        assert!(joined.contains(expected), "missing `{}` in `{}`", expected, joined);
    }
    for removed in [
        "--api-key",
        "--mtp-policy",
        "--mtp-draft-vocab",
        "--prompt-lookup",
        "--draft-tokens",
        "--prefill-chunk",
        "--enable-yarn",
        "--mmproj",
    ] {
        assert!(!joined.contains(removed), "unexpected `{}` in `{}`", removed, joined);
    }

    cfg.context = 409_600;
    let yarn_args = build_args(&cfg, Path::new("model.gguf"), None, None, None).join(" ");
    assert!(yarn_args.contains("--context 409600"));
    assert!(yarn_args.contains("--enable-yarn"));

    let shown = redacted_command(Path::new("gufo.exe"), &args);
    assert!(shown.contains("\"cache dir\""));
    let masked = redacted_command(
        Path::new("gufo.exe"),
        &["--api-key".to_string(), "sk-gufo-secret".to_string()],
    );
    assert!(!masked.contains("sk-gufo-secret"));
    assert!(masked.contains("--api-key ******"));
}

#[test]
fn test_build_args_inkling2_dspark_yarn_off_and_extra_args() {
    let cfg = GufoServerConfig {
        served_model_name: "inkling-2-mini".to_string(),
        context: 1_048_576,
        sessions: 4,
        speculative: "dspark".to_string(),
        yarn_mode: "off".to_string(),
        extra_args: r#"--extension "D:\Models\Inkling 2\ext.dll" --log-level debug"#.to_string(),
        ..Default::default()
    };
    let args = build_args(
        &cfg,
        Path::new("Inkling-2-Mini-UD-Q4_K_XL.gguf"),
        Some(SpeculativeArg::Dspark(Path::new("Inkling-2-Mini-dspark-Q8_0.gguf"))),
        Some(Path::new("mmproj-BF16.gguf")),
        None,
    );
    let joined = args.join(" ");
    assert!(joined.contains("--served-model-name inkling-2-mini"));
    assert!(joined.contains("--context 1048576"));
    assert!(!joined.contains("--enable-yarn"));
    assert!(joined.contains("--speculative dspark --dspark-model Inkling-2-Mini-dspark-Q8_0.gguf"));
    assert!(joined.contains("--mmproj mmproj-BF16.gguf"));
    assert!(args.contains(&"--extension".to_string()));
    assert!(args.contains(&r"D:\Models\Inkling 2\ext.dll".to_string()));
    assert!(args.contains(&"--log-level".to_string()));
    assert!(args.contains(&"debug".to_string()));
}

#[test]
fn test_parse_gufo_version_output_v035_and_v037_inkling2() {
    let v035 = r#"
gufo version 0.35.0 (0260e1162f8713caee4d3f4ff77e017de7165f9c)
Extension API: 0.3.20
Extension selection: lock
Built extensions:
  deepseek_v4_flash 0.1.0 (src/models/deepseek_v4_flash)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  provider deepseek4: available
  provider flash-next-q4: available
"#;
    let info_35 = parse_gufo_version_output(v035);
    assert_eq!(info_35.version.as_deref(), Some("0.35.0"));
    assert_eq!(
        info_35.revision.as_deref(),
        Some("0260e1162f8713caee4d3f4ff77e017de7165f9c")
    );
    assert!(!info_35.supports_inkling2);
    assert!(!info_35.supports_qwen_image);
    assert!(!info_35.supports_yue2);
    assert!(info_35.extensions.contains(&"qwen38_flash_next".to_string()));

    let v037 = r#"
gufo version 0.37.0 (e90fbadc15ad971e8b3c069e2ab783bc33a7be9c)
Extension API: 0.3.22
Extension selection: lock
Built extensions:
  inkling2 0.1.0 (src/models/inkling2)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  provider inkling2: available
  provider flash-next-q4: available
"#;
    let info_37 = parse_gufo_version_output(v037);
    assert_eq!(info_37.version.as_deref(), Some("0.37.0"));
    assert!(info_37.supports_inkling2);
    assert!(!info_37.supports_qwen4);
    assert!(!info_37.supports_qwen_image);
    assert!(info_37.extensions.contains(&"inkling2".to_string()));
    assert!(info_37.providers.contains(&"inkling2".to_string()));

    let v040 = r#"
gufo version 0.40.0 (37f2000f4a46aea9a63e481c1fa26c7b014d4f21)
Extension API: 0.3.67
Built extensions:
  deepseek_v4_flash 0.1.0 (src/models/deepseek_v4_flash)
  embedding_gemma2 0.1.0 (src/models/embedding_gemma2)
  inkling2 0.1.0 (src/models/inkling2)
  qwen 0.1.0 (src/models/qwen)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  qwen3_reranker 0.1.0 (src/models/qwen3_reranker)
  qwen4_35b_a3b 0.1.0 (src/models/qwen4_35b_a3b)
  qwen_image_21 0.1.0 (src/models/qwen_image_21)
  provider deepseek4: available
  provider embeddinggemma-2: available
  provider inkling2: available
  provider qwen27-q4: available
  provider flash-next-q4: available
  provider qwen3-reranker: available
  provider qwen4-35b-a3b-q4: available
  provider qwen-image-21: available
"#;
    let info_40 = parse_gufo_version_output(v040);
    assert_eq!(info_40.version.as_deref(), Some("0.40.0"));
    assert!(info_40.supports_inkling2);
    assert!(info_40.supports_qwen4);
    assert!(info_40.supports_qwen_image);
    assert!(!info_40.supports_flux_klein);
    assert!(!info_40.supports_krea2);
    assert!(info_40.supports_qwen3_reranker);
    assert!(info_40.supports_embedding_gemma2);
    assert!(info_40.supports_deepseek4);
    assert!(info_40.supports_qwen27);
    assert!(!info_40.supports_yue2);
    assert!(info_40.extensions.contains(&"deepseek_v4_flash".to_string()));
    assert!(info_40.extensions.contains(&"embedding_gemma2".to_string()));
    assert!(info_40.extensions.contains(&"qwen".to_string()));
    assert!(info_40.extensions.contains(&"qwen4_35b_a3b".to_string()));
    assert!(info_40.extensions.contains(&"qwen_image_21".to_string()));
    assert!(info_40.extensions.contains(&"qwen3_reranker".to_string()));
    assert!(info_40.providers.contains(&"deepseek4".to_string()));
    assert!(info_40.providers.contains(&"embeddinggemma-2".to_string()));
    assert!(info_40.providers.contains(&"qwen27-q4".to_string()));
    assert!(info_40.providers.contains(&"qwen4-35b-a3b-q4".to_string()));
    assert!(info_40.providers.contains(&"qwen-image-21".to_string()));
    assert!(info_40.providers.contains(&"qwen3-reranker".to_string()));

    let v043_ext = r#"
gufo version 0.43.0 (b4ffa663343bc76d565d554a91a4985e8fe005e7)
Extension API: 0.3.111
Built extensions:
  qwen_image_21 0.1.0 (src/models/qwen_image_21)
  flux_klein 0.2.0 (extensions/flux_klein)
  krea2 0.1.0 (extensions/krea2)
  provider qwen-image-21: available
  provider flux-klein: available
  provider krea2: available
"#;
    let info_43 = parse_gufo_version_output(v043_ext);
    assert!(info_43.supports_qwen_image);
    assert!(info_43.supports_flux_klein);
    assert!(info_43.supports_krea2);
    assert!(!info_43.supports_nemochonk);
    assert!(!info_43.supports_loom);

    let v045 = r#"
gufo version 0.45.0 (3b440f2445c2901626220821dc0f0ebb7b6a52c1)
Extension API: 0.3.138
Extension selection: lock
Built extensions:
  deepseek41flash 0.7.0 (src/models/deepseek41flash)
  embedding_gemma2 0.1.0 (src/models/embedding_gemma2)
  inkling2 0.1.0 (src/models/inkling2)
  loom 0.3.6 (src/models/loom)
  minimax_h3 0.1.0 (src/models/minimax_h3)
  nemochonk_nano 0.1.0 (src/models/nemochonk_nano)
  qwen 0.1.0 (src/models/qwen)
  qwen38_flash_next 0.1.0 (src/models/qwen38_flash_next)
  qwen3_asr 0.1.0 (src/models/qwen3_asr)
  qwen3_reranker 0.1.0 (src/models/qwen3_reranker)
  qwen3_tts 0.1.0 (src/models/qwen3_tts)
  qwen4_35b_a3b 0.1.0 (src/models/qwen4_35b_a3b)
  qwen_image_21 0.1.0 (src/models/qwen_image_21)
  yue2 0.1.0 (src/models/yue2)
  provider deepseek41: available
  provider embeddinggemma-2: available
  provider inkling2: available
  provider loom-text: available
  provider minimax-h3: available
  provider nemochonk-nano: available
  provider qwen27-q4: available
  provider flash-next-q4: available
  provider qwen3-asr: available
  provider qwen3-reranker: available
  provider qwen3-tts: available
  provider qwen4-35b-a3b-q4: available
  provider qwen-image-21: available
  provider yue2: available
"#;
    let info_45 = parse_gufo_version_output(v045);
    assert_eq!(info_45.version.as_deref(), Some("0.45.0"));
    assert!(info_45.supports_nemochonk);
    assert!(info_45.supports_loom);
    assert!(info_45.supports_deepseek4);
    assert!(info_45.supports_qwen4);
    assert!(info_45.supports_qwen27);
    assert!(info_45.supports_inkling2);
    assert!(info_45.supports_qwen_image);
    assert!(info_45.supports_qwen3_reranker);
    assert!(info_45.supports_embedding_gemma2);
    assert!(info_45.supports_qwen3_asr);
    assert!(info_45.supports_qwen3_tts);
    assert!(info_45.supports_yue2);
}

#[test]
fn test_version_at_least() {
    assert!(version_at_least(Some("0.40.0"), 0, 40));
    assert!(version_at_least(Some("v0.41.2"), 0, 40));
    assert!(version_at_least(Some("1.0.0"), 0, 40));
    assert!(!version_at_least(Some("0.37.0"), 0, 40));
    assert!(!version_at_least(Some("0.39.9"), 0, 40));
    assert!(!version_at_least(None, 0, 40));
    assert!(!version_at_least(Some("invalid"), 0, 40));
}

#[test]
fn test_build_args_qwen4_builtin_mtp_and_no_auto_yarn() {
    let cfg = GufoServerConfig {
        model_family: "qwen4-35b-a3b".to_string(),
        served_model_name: "qwen4-35b-a3b".to_string(),
        context: 409_600,
        sessions: 2,
        think: "auto".to_string(),
        reasoning_effort: "high".to_string(),
        temperature: 0.7,
        yarn_mode: "auto".to_string(),
        speculative: "mtp".to_string(),
        ..Default::default()
    };
    let args = build_args(
        &cfg,
        Path::new("Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"),
        Some(SpeculativeArg::MtpBuiltin),
        Some(Path::new("mmproj-BF16.gguf")),
        None,
    );
    let joined = args.join(" ");
    assert!(joined.contains("--speculative mtp"));
    assert!(!joined.contains("--mtp-model"));
    assert!(!args.contains(&"--enable-yarn".to_string()));
    assert!(joined.contains("--reasoning-effort high"));
    assert!(joined.contains("--mmproj mmproj-BF16.gguf"));

    let cfg_1m = GufoServerConfig {
        context: 1_048_576,
        speculative: "dflash2".to_string(),
        ..cfg
    };
    let dflash_args = build_args(
        &cfg_1m,
        Path::new("Qwen4-35B-A3B-UNCENSORED-STACK-UD-Q4_K_XL-00001-of-00002.gguf"),
        Some(SpeculativeArg::Dflash2(Path::new("Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf"))),
        Some(Path::new("mmproj-BF16.gguf")),
        None,
    );
    let dflash_joined = dflash_args.join(" ");
    assert!(dflash_joined.contains("--context 1048576"));
    assert!(!dflash_args.contains(&"--enable-yarn".to_string()));
    assert!(dflash_joined.contains("--speculative dflash2 --dflash-model Qwen4-35B-A3B-DFlash2-Q4_K_M.gguf"));
}

#[test]
fn test_build_args_qwen_image_and_turbo_with_loras() {
    let cfg = GufoServerConfig {
        model_family: "qwen-image-2.1".to_string(),
        served_model_name: "Qwen-Image-2.1".to_string(),
        port: 12223,
        max_request_bytes: 67_108_864,
        image_loras: "voxel=D:\\Loras\\voxel,v1.safetensors\n\nfix=D:\\Loras\\fix.safetensors\ninvalid_without_eq"
            .to_string(),
        image_lora_defaults: "voxel:0.8, fix:0.5".to_string(),
        extra_args: "--log-level debug".to_string(),
        ..Default::default()
    };
    let args = build_args(&cfg, Path::new("qwen-image-2.1"), None, None, None);
    assert_eq!(args[0], "serve");
    assert_eq!(args[1], "image");
    let joined = args.join(" ");
    assert!(joined.contains("--model qwen-image-2.1"));
    assert!(joined.contains("--served-model-name Qwen-Image-2.1"));
    assert!(joined.contains("--lora voxel=D:\\Loras\\voxel,v1.safetensors"));
    assert!(joined.contains("--lora fix=D:\\Loras\\fix.safetensors"));
    assert!(!joined.contains("invalid_without_eq"));
    assert!(joined.contains("--lora-default voxel:0.8"));
    assert!(joined.contains("--lora-default fix:0.5"));
    assert!(joined.contains("--log-level debug"));
    for forbidden in [
        "llm",
        "--sessions",
        "--context",
        "--enable-yarn",
        "--max-output-bytes",
        "--think",
        "--reasoning-effort",
        "--reasoning-budget",
        "--preserve-thinking",
        "--temperature",
        "--max-tokens",
        "--speculative",
        "--cache-disk",
        "--mmproj",
    ] {
        assert!(!args.contains(&forbidden.to_string()), "unexpected LLM arg `{}` in `{}`", forbidden, joined);
    }

    let turbo_cfg = GufoServerConfig {
        model_family: "qwen-image-2.1-turbo".to_string(),
        served_model_name: "Qwen-Image-2.1-Turbo".to_string(),
        ..Default::default()
    };
    let turbo_args = build_args(&turbo_cfg, Path::new("qwen-image-2.1-turbo"), None, None, None);
    assert_eq!(turbo_args[0], "serve");
    assert_eq!(turbo_args[1], "image");
    assert!(turbo_args.contains(&"qwen-image-2.1-turbo".to_string()));
    assert!(turbo_args.contains(&"Qwen-Image-2.1-Turbo".to_string()));
}

#[test]
fn test_is_managed_model_id() {
    assert!(is_managed_model_id("inkling-2-mini"));
    assert!(is_managed_model_id("  qwen3.8-flash-next "));
    assert!(is_managed_model_id("qwen-image-2.1"));
    assert!(is_managed_model_id("qwen-image-2.1-turbo"));
    assert!(!is_managed_model_id(""));
    assert!(!is_managed_model_id(r"D:\Models\Inkling-2-Mini-UD-Q4_K_XL.gguf"));
    assert!(!is_managed_model_id("models/inkling-2-mini"));
    assert!(!is_managed_model_id("Inkling-2-Mini-UD-Q4_K_XL.gguf"));
}

#[test]
fn test_build_args_inkling2_official_reasoning_and_no_auto_yarn() {
    // Inkling 2 Mini 原生 1M 上下文，yarn_mode="auto" 時不應附加 --enable-yarn
    let cfg = GufoServerConfig {
        model_family: "inkling-2-mini".to_string(),
        served_model_name: "inkling-2-mini".to_string(),
        context: 1_048_576,
        think: "auto".to_string(),
        reasoning_effort: "medium".to_string(),
        reasoning_budget: 2048,
        preserve_thinking: "on".to_string(),
        temperature: 1.0,
        yarn_mode: "auto".to_string(),
        speculative: "off".to_string(),
        ..Default::default()
    };
    let args = build_args(&cfg, Path::new("inkling-2-mini"), None, None, None);
    let joined = args.join(" ");
    assert!(!args.contains(&"--enable-yarn".to_string()));
    assert!(joined.contains("--model inkling-2-mini"));
    assert!(joined.contains("--context 1048576"));
    assert!(joined.contains("--reasoning-effort medium"));
    assert!(joined.contains("--reasoning-budget 2048"));
    assert!(joined.contains("--preserve-thinking on"));
    assert!(joined.contains("--temperature 1"));

    // context=0 應省略 --context；think="off" 時不應同時傳 --reasoning-effort
    let cfg_off = GufoServerConfig {
        model_family: "inkling-2-mini".to_string(),
        context: 0,
        think: "off".to_string(),
        reasoning_effort: "high".to_string(),
        reasoning_budget: -1,
        preserve_thinking: "auto".to_string(),
        ..Default::default()
    };
    let off_args = build_args(&cfg_off, Path::new("m.gguf"), None, None, None);
    assert!(!off_args.contains(&"--context".to_string()));
    assert!(!off_args.contains(&"--reasoning-effort".to_string()));
    assert!(!off_args.contains(&"--reasoning-budget".to_string()));
    assert!(!off_args.contains(&"--preserve-thinking".to_string()));
}

#[test]
fn test_yarn_mode_auto_on_off() {
    let auto_low = GufoServerConfig {
        context: 131_072,
        yarn_mode: "auto".to_string(),
        ..Default::default()
    };
    assert!(!build_args(&auto_low, Path::new("m.gguf"), None, None, None)
        .contains(&"--enable-yarn".to_string()));

    let force_on = GufoServerConfig {
        context: 65_536,
        yarn_mode: "on".to_string(),
        ..Default::default()
    };
    assert!(build_args(&force_on, Path::new("m.gguf"), None, None, None)
        .contains(&"--enable-yarn".to_string()));

    let force_off = GufoServerConfig {
        context: 1_048_576,
        yarn_mode: "off".to_string(),
        ..Default::default()
    };
    assert!(!build_args(&force_off, Path::new("m.gguf"), None, None, None)
        .contains(&"--enable-yarn".to_string()));
}

#[test]
fn test_split_cli_args_windows_paths_and_quotes() {
    let parsed = split_cli_args(
        r#"--flag-a "C:\Program Files\Gufo\ext.dll" --flag-b 'single quoted' --plain=123"#,
    );
    assert_eq!(
        parsed,
        vec![
            "--flag-a",
            r"C:\Program Files\Gufo\ext.dll",
            "--flag-b",
            "single quoted",
            "--plain=123",
        ]
    );
}

#[test]
fn test_build_args_omits_unset_options() {
    let cfg = GufoServerConfig {
        max_tokens: 0,
        ..Default::default()
    };
    let args = build_args(&cfg, Path::new("model.gguf"), None, None, None).join(" ");
    for absent in [
        "--api-key",
        "--max-tokens",
        "--speculative",
        "--draft-tokens",
        "--mtp-draft-vocab",
        "--prefill-chunk",
        "--cache-disk",
        "--enable-yarn",
    ] {
        assert!(!args.contains(absent), "unexpected `{}` in `{}`", absent, args);
    }
}

#[test]
fn test_listening_detection_ignores_errors() {
    assert!(is_listening_line("2026-01-01 00:00:00 [INFO] [http] event=listening address=127.0.0.1:12223"));
    assert!(!is_listening_line("[ERROR] [http] Error starting HTTP server: address in use"));
    assert!(!is_listening_line("serving model flash-next"));
}

#[tokio::test]
async fn test_manager_initial_status() {
    let manager = GufoManager::new();
    let status = manager.get_status(None).await;
    assert_eq!(status.state, ServerStateEnum::Stopped);
    assert_eq!(status.host, "127.0.0.1");
    assert_eq!(status.port, 12223);
    assert_eq!(status.pid, None);
    assert_eq!(status.endpoint, "http://127.0.0.1:12223/v1");
    assert!(status.https_enabled);
    assert_eq!(status.https_port, 12443);
    assert!(!status.https_running);
    assert_eq!(status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));

    // 未啟動也未接管時，stop 不應終止任何程序，也不會死鎖
    let stop_status = manager.stop(None).await.unwrap();
    assert_eq!(stop_status.state, ServerStateEnum::Stopped);
}

async fn spawn_exiting_child() -> Child {
    #[cfg(target_os = "windows")]
    let child = Command::new("cmd").args(["/C", "exit 0"]).spawn().unwrap();
    #[cfg(not(target_os = "windows"))]
    let child = Command::new("sh").args(["-c", "exit 0"]).spawn().unwrap();
    child
}

#[tokio::test]
async fn test_unexpected_process_exit_resets_status() {
    let manager = GufoManager::new();
    {
        let mut rt = manager.shared.runtime_mutex(EngineRole::Primary).lock().await;
        rt.child = Some(spawn_exiting_child().await);
        rt.state = ServerStateEnum::Running;
        rt.start_time = Some(Instant::now());
    }
    tokio::time::sleep(Duration::from_millis(300)).await;

    let status = manager.get_status(None).await;
    assert_eq!(status.state, ServerStateEnum::Stopped);
    assert_eq!(status.pid, None);
    assert_eq!(status.uptime_secs, 0);
}

fn spawn_long_running_child() -> Child {
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("ping");
        command.args(["-n", "60", "127.0.0.1"]);
        command
    };
    #[cfg(not(target_os = "windows"))]
    let mut command = {
        let mut command = Command::new("sleep");
        command.arg("60");
        command
    };
    command
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap()
}

#[tokio::test]
async fn test_cancel_restart_only_takes_the_process_that_served_the_request() {
    let manager = GufoManager::new();
    let role = EngineRole::Image;
    let child = spawn_long_running_child();
    let pid = child.id().unwrap();
    {
        let mut rt = manager.shared.runtime_mutex(role).lock().await;
        rt.child = Some(child);
        rt.state = ServerStateEnum::Running;
    }
    let generation = manager.shared.generation_for(role);

    // 請求是由先前的程序處理，代表引擎已重新啟動過
    let outcome = manager.take_child_for_restart(role, Some(pid + 1)).await;
    assert_eq!(outcome.unwrap_err(), ImageRecovery::NotNeeded);

    // 接管的引擎不可自行終止
    manager.shared.runtime_mutex(role).lock().await.adopted = true;
    let outcome = manager.take_child_for_restart(role, Some(pid)).await;
    assert_eq!(outcome.unwrap_err(), ImageRecovery::Manual);
    manager.shared.runtime_mutex(role).lock().await.adopted = false;
    assert_eq!(manager.shared.generation_for(role), generation);

    let mut taken = manager.take_child_for_restart(role, Some(pid)).await.unwrap();
    assert_eq!(taken.id(), Some(pid));
    {
        // 顯示為載入中，等待中的請求才不會當成引擎已停止
        let rt = manager.shared.runtime_mutex(role).lock().await;
        assert_eq!(rt.state, ServerStateEnum::Starting);
        assert!(rt.child.is_none());
    }
    // 舊程序的監控任務必須失效
    assert_ne!(manager.shared.generation_for(role), generation);

    // 重複呼叫不會再次重新啟動
    let outcome = manager.take_child_for_restart(role, Some(pid)).await;
    assert_eq!(outcome.unwrap_err(), ImageRecovery::NotNeeded);
    taken.kill().await.unwrap();
}

/// 前端 `imageRequest.ts` 以這些文字傳入原因。
#[test]
fn test_recovery_reason_matches_frontend_values() {
    let parse = |text: &str| serde_json::from_value::<RecoveryReason>(text.into()).unwrap();
    assert_eq!(parse("cancelled"), RecoveryReason::Cancelled);
    assert_eq!(parse("failed"), RecoveryReason::Failed);
}

#[tokio::test]
async fn test_exit_during_startup_reports_error() {
    let manager = GufoManager::new();
    {
        let mut rt = manager.shared.runtime_mutex(EngineRole::Primary).lock().await;
        rt.child = Some(spawn_exiting_child().await);
        rt.state = ServerStateEnum::Starting;
    }
    tokio::time::sleep(Duration::from_millis(300)).await;

    let status = manager.get_status(None).await;
    assert_eq!(status.state, ServerStateEnum::Error);
    assert!(status.error_message.is_some());
}

#[tokio::test]
async fn test_resolve_relative_path() {
    let p = GufoManager::resolve_path("Cargo.toml");
    assert!(p.ends_with("Cargo.toml"));
}

#[test]
fn test_data_dir_does_not_depend_on_launch_location() {
    let base = std::env::temp_dir().join("studio");
    let elsewhere = std::env::temp_dir().join("elsewhere");
    assert_eq!(data_dir_in(&base, "", "gufo-cache"), base.join("gufo-cache"));
    assert_eq!(data_dir_in(&base, "  my-cache ", "gufo-cache"), base.join("my-cache"));
    assert_eq!(data_dir_in(&base, &elsewhere.to_string_lossy(), "gufo-cache"), elsewhere);

    let mut cfg = GufoServerConfig { cache_disk_dir: String::new(), ..Default::default() };
    assert_eq!(GufoManager::cache_dir(&cfg), GufoManager::app_base_dir().join("gufo-cache"));
    // `Cargo.toml` 存在於目前工作目錄，資料目錄也不可因此改用工作目錄
    cfg.cache_disk_dir = "Cargo.toml".to_string();
    assert_eq!(GufoManager::cache_dir(&cfg), GufoManager::app_base_dir().join("Cargo.toml"));
}

#[test]
fn test_find_local_model_searches_configured_root() {
    let root = crate::config_file::tests::temp_dir("find_local_model");
    let root_text = root.to_string_lossy().to_string();
    let find = |names: &[&str]| {
        let names: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        find_local_model(&root_text, &names)
    };
    assert_eq!(find(&["Gufo-Test-Model"]), None);
    assert_eq!(find_local_model("", &["Gufo-Test-Model".to_string()]), None);

    let nested = root.join("GGUF").join("gufo-models").join("Gufo-Test-Model");
    std::fs::create_dir_all(&nested).unwrap();
    assert_eq!(find(&["Gufo-Test-Model"]), Some(nested.to_string_lossy().to_string()));

    // 根目錄本身優先於分類資料夾；名稱的順序又優先於位置
    let direct = root.join("Gufo-Test-Model");
    std::fs::create_dir_all(&direct).unwrap();
    assert_eq!(find(&["Gufo-Test-Model"]), Some(direct.to_string_lossy().to_string()));
    let preferred = root.join("Reranker").join("Gufo-Test-Preferred");
    std::fs::create_dir_all(&preferred).unwrap();
    assert_eq!(
        find(&["Gufo-Test-Preferred", "Gufo-Test-Model"]),
        Some(preferred.to_string_lossy().to_string())
    );
}

#[test]
fn test_official_models_use_the_store_then_the_configured_root() {
    let root = crate::config_file::tests::temp_dir("official_models");
    let store = root.join("store");
    let mut cfg = GufoServerConfig {
        models_root: root.to_string_lossy().to_string(),
        model_store_dir: store.to_string_lossy().to_string(),
        ..Default::default()
    };
    cfg.music_server.job_root = root.join("jobs").to_string_lossy().to_string();
    let cases = [
        (EngineRole::Image, "qwen-image-2.1-turbo", "Diffusers", "Qwen-Image-2.1-Turbo", "model_index.json"),
        (EngineRole::Rerank, "qwen3-reranker-0.6b", "Safetensors", "Qwen3-Reranker-0.6B", "config.json"),
        (EngineRole::Embedding, "embeddinggemma-2", "Embedding", "EmbeddingGemma-2", "config.json"),
        (EngineRole::Asr, "qwen3-asr", "Safetensors", "Qwen3-ASR-1.7B", "config.json"),
        (EngineRole::Tts, "qwen3-tts", "Safetensors", "Qwen3-TTS-12Hz-1.7B-Base", "config.json"),
        (EngineRole::Music, "yue2-3b", "Safetensors", "YuE2-3B", "config.json"),
    ];
    for (role, id, group, name, marker) in cases {
        let launch = |cfg: &GufoServerConfig| prepare_sidecar(role, cfg, None, false).unwrap();
        // 兩處都沒有時交給 gufo，由它說明尚未安裝
        assert!(launch(&cfg).args.contains(&id.to_string()), "{role:?}");

        let local = root.join(group).join(name);
        std::fs::create_dir_all(&local).unwrap();
        std::fs::write(local.join(marker), "{}").unwrap();
        let fallback = launch(&cfg);
        assert!(fallback.model_notice.is_some(), "{role:?}");
        assert!(fallback.args.contains(&local.to_string_lossy().to_string()), "{role:?}: {:?}", fallback.args);

        // 只看設定的模型庫，不受電腦預設位置中的模型影響
        std::fs::create_dir_all(store.join(id)).unwrap();
        std::fs::write(store.join(id).join(marker), "{}").unwrap();
        let installed = launch(&cfg);
        assert!(installed.model_notice.is_none(), "{role:?}");
        assert!(installed.args.contains(&id.to_string()), "{role:?}: {:?}", installed.args);
    }
}

#[test]
fn test_gufo_command_passes_the_model_store() {
    let store_env = |raw: &str| {
        let cfg = GufoServerConfig { model_store_dir: raw.to_string(), ..Default::default() };
        let command = GufoManager::gufo_command(Path::new("gufo.exe"), &cfg);
        let value = command
            .as_std()
            .get_envs()
            .find(|(key, _)| *key == MODEL_STORE_ENV)
            .and_then(|(_, value)| value.map(PathBuf::from));
        assert_eq!(value, GufoManager::model_store_dir(&cfg));
        value
    };
    // 沒有設定時不可帶入變數，否則會蓋掉使用者自己的環境變數
    assert_eq!(store_env("  "), None);
    let absolute = std::env::temp_dir().join("gufo store");
    assert_eq!(store_env(&absolute.to_string_lossy()), Some(absolute));
    // gufo 會把相對路徑當成目前工作目錄，因此要先換成絕對路徑
    assert_eq!(store_env("my-store"), Some(GufoManager::app_base_dir().join("my-store")));
}

#[test]
fn test_parse_metrics_log_line() {
    let sample = "2026-10-24 14:00:00 [INFO] [http] request=r2 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=4520.5 outcome=completed prompt_tokens=512 prefill_tokens=512 generated_tokens=159 finish=stop cache=miss cached_tokens=0 queue_ms=0.1 ttft_ms=12.5 prefill_tps=1240.5 decode_tps=31.8 batch_width=1 draft_accepted=85 draft_proposed=100 acceptance_pct=85.0";
    let parsed = InferenceMetrics::parse_log_line(sample).expect("Should parse successfully");
    assert_eq!(parsed.request_id, "r2");
    assert_eq!(parsed.method, "POST");
    assert_eq!(parsed.path, "/v1/chat/completions");
    assert_eq!(parsed.status, 200);
    assert_eq!(parsed.prompt_tokens, 512);
    assert_eq!(parsed.prefill_tokens, 512);
    assert_eq!(parsed.generated_tokens, 159);
    assert_eq!(parsed.outcome, "completed");
    assert_eq!(parsed.finish, "stop");
    assert_eq!(parsed.cache, "miss");
    assert_eq!(parsed.cached_tokens, 0);
    assert!((parsed.cache_hit_pct - 0.0).abs() < 0.01);
    assert!((parsed.prefill_tps - 1240.5).abs() < 0.01);
    assert!((parsed.decode_tps - 31.8).abs() < 0.01);
    assert!((parsed.ttft_ms - 12.5).abs() < 0.01);
    assert_eq!(parsed.draft_accepted, 85);
    assert_eq!(parsed.draft_proposed, 100);
    assert_eq!(parsed.acceptance_pct, Some(85.0));
}

#[test]
fn test_parse_metrics_cache_hit_and_miss_diagnostics() {
    let memory_hit = "2026-11-19 22:00:00 [INFO] [http] request=r8 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=1800.0 outcome=completed prompt_tokens=20000 prefill_tokens=800 generated_tokens=120 finish=stop cache=memory cached_tokens=19200 cache_restore_ms=14.2 queue_ms=0.1 ttft_ms=650.0 prefill_tps=1280.0 decode_tps=42.5 batch_width=1 draft_accepted=60 draft_proposed=80 acceptance_pct=75.0 lookup_accepted=12 lookup_proposed=16";
    let parsed = InferenceMetrics::parse_log_line(memory_hit).expect("memory hit metrics");
    assert_eq!(parsed.cache, "memory");
    assert_eq!(parsed.cached_tokens, 19200);
    assert_eq!(parsed.prefill_tokens, 800);
    assert!((parsed.cache_hit_pct - 96.0).abs() < 0.01);
    assert!((parsed.cache_restore_ms - 14.2).abs() < 0.01);
    assert_eq!(parsed.lookup_accepted, 12);
    assert_eq!(parsed.lookup_proposed, 16);
    assert_eq!(parsed.cache_miss_reason, None);

    let disk_hit = "2026-11-19 22:01:00 [INFO] [http] request=r9 event=completed method=POST path=/v1/responses status=200 duration_ms=2100.0 outcome=completed prompt_tokens=10000 prefill_tokens=0 generated_tokens=50 finish=length cache=disk cached_tokens=10000 cache_restore_ms=85.5 queue_ms=0.2 ttft_ms=90.0 prefill_tps=0.0 decode_tps=40.0 batch_width=1 draft_accepted=0 draft_proposed=0";
    let parsed_disk = InferenceMetrics::parse_log_line(disk_hit).expect("disk hit metrics");
    assert_eq!(parsed_disk.cache, "disk");
    assert_eq!(parsed_disk.finish, "length");
    assert_eq!(parsed_disk.cached_tokens, 10000);
    assert_eq!(parsed_disk.prefill_tokens, 0);
    assert!((parsed_disk.cache_hit_pct - 100.0).abs() < 0.01);
    assert!((parsed_disk.cache_restore_ms - 85.5).abs() < 0.01);

    let prefix_miss = "2026-11-19 22:02:00 [INFO] [http] request=r10 event=completed method=POST path=/v1/chat/completions status=200 duration_ms=9200.0 outcome=completed prompt_tokens=18000 prefill_tokens=18000 generated_tokens=90 finish=stop cache=miss cached_tokens=0 cache_restore_ms=0.0 queue_ms=0.1 ttft_ms=8100.0 prefill_tps=2200.0 decode_tps=38.0 batch_width=1 draft_accepted=40 draft_proposed=60 cache_miss_reason=prefix_changed common_prefix_tokens=420 nearest_checkpoint_tokens=15000";
    let parsed_miss = InferenceMetrics::parse_log_line(prefix_miss).expect("prefix miss metrics");
    assert_eq!(parsed_miss.cache, "miss");
    assert_eq!(parsed_miss.cached_tokens, 0);
    assert!((parsed_miss.cache_hit_pct - 0.0).abs() < 0.01);
    assert_eq!(parsed_miss.cache_miss_reason.as_deref(), Some("prefix_changed"));
    assert_eq!(parsed_miss.common_prefix_tokens, Some(420));
    assert_eq!(parsed_miss.nearest_checkpoint_tokens, Some(15000));
}

#[test]
fn test_parse_active_and_completed_request_lines() {
    let received = "2026-11-19 22:05:00 [INFO] [http] request=r15 event=received method=POST path=/v1/chat/completions body_bytes=84320";
    let active = ActiveInferenceRequest::parse_received_line(received).expect("should parse received POST");
    assert_eq!(active.request_id, "r15");
    assert_eq!(active.method, "POST");
    assert_eq!(active.path, "/v1/chat/completions");
    assert_eq!(active.body_bytes, 84320);

    let get_models = "2026-11-19 22:05:00 [INFO] [http] request=r16 event=received method=GET path=/v1/models body_bytes=0";
    assert!(ActiveInferenceRequest::parse_received_line(get_models).is_none());

    let completed = "2026-11-19 22:05:03 [WARN] [http] request=r15 event=completed method=POST path=/v1/chat/completions status=400 duration_ms=1.2 outcome=completed error_code=invalid_messages";
    assert_eq!(parse_completed_request_id(completed).as_deref(), Some("r15"));

    let img_gen = "2026-12-01 10:00:00 [INFO] [http] request=r17 event=received method=POST path=/v1/images/generations body_bytes=240";
    assert_eq!(
        ActiveInferenceRequest::parse_received_line(img_gen).map(|r| r.path),
        Some("/v1/images/generations".to_string())
    );

    let img_edit = "2026-12-01 10:01:00 [INFO] [http] request=r18 event=received method=POST path=/v1/images/edits body_bytes=1048576";
    assert_eq!(
        ActiveInferenceRequest::parse_received_line(img_edit).map(|r| r.path),
        Some("/v1/images/edits".to_string())
    );

    let rerank_req = "2026-12-13 10:00:00 [INFO] [http] request=r19 event=received method=POST path=/v1/rerank body_bytes=512";
    assert_eq!(
        ActiveInferenceRequest::parse_received_line(rerank_req).map(|r| r.path),
        Some("/v1/rerank".to_string())
    );
}

#[test]
fn test_build_image_sidecar_args_with_loras() {
    let img_cfg = ImageServerConfig {
        auto_start: true,
        model_family: "qwen-image-2.1-turbo".to_string(),
        model_path: r"D:\Models\Diffusers\Qwen-Image-2.1-Turbo".to_string(),
        served_model_name: "Qwen-Image-2.1-Turbo".to_string(),
        port: 12225,
        max_request_bytes: 67_108_864,
        steps_default: 24,
        loras: "style=D:\\Loras\\style.safetensors".to_string(),
        lora_defaults: "style:0.8".to_string(),
        extra_args: "--log-level debug".to_string(),
        profiles: Vec::new(),
        active_profile_id: String::new(),
    };
    let args = build_image_sidecar_args(&img_cfg, Path::new(r"D:\Models\Diffusers\Qwen-Image-2.1-Turbo"));
    assert_eq!(args[0], "serve");
    assert_eq!(args[1], "image");
    let joined = args.join(" ");
    assert!(joined.contains("--port 12225"));
    assert!(joined.contains("--served-model-name Qwen-Image-2.1-Turbo"));
    assert!(joined.contains("--steps-default 24"));
    assert!(joined.contains("--lora style=D:\\Loras\\style.safetensors"));
    assert!(joined.contains("--lora-default style:0.8"));
    assert!(joined.contains("--log-level debug"));
}

#[test]
fn test_image_family_and_managed_id_with_safetensors() {
    assert!(is_image_model_family("qwen-image-2.1"));
    assert!(is_image_model_family("qwen-image-2.1-turbo"));
    assert!(is_image_model_family("flux-klein"));
    assert!(is_image_model_family("krea2"));
    assert!(is_image_model_family("custom-image"));
    assert!(!is_image_model_family("qwen4-35b-a3b"));

    assert!(is_managed_model_id("qwen-image-2.1-turbo"));
    assert!(!is_managed_model_id("custom-dit.safetensors"));
    assert!(!is_managed_model_id("model.ckpt"));
    assert!(!is_managed_model_id("weights.pt"));
    assert!(!is_managed_model_id("model.bin"));
}

#[test]
fn test_image_server_default_config_and_legacy_deser() {
    let cfg: GufoServerConfig = serde_json::from_str(r#"{"port":12223}"#).unwrap();
    assert_eq!(cfg.image_server.port, 12225);
    assert_eq!(cfg.image_server.model_family, "qwen-image-2.1-turbo");
    assert_eq!(cfg.image_server.served_model_name, "Qwen-Image-2.1-Turbo");
    assert_eq!(cfg.image_server.steps_default, 0);
    assert!(cfg.image_server.profiles.is_empty());
    assert!(cfg.image_server.active_profile_id.is_empty());
    assert!(!cfg.image_server.auto_start);

    let with_profile = ImageModelProfile {
        id: "img-1".to_string(),
        name: "My FLUX".to_string(),
        model_family: "flux-klein".to_string(),
        model_path: r"D:\Models\flux-klein.safetensors".to_string(),
        served_model_name: "My-FLUX".to_string(),
        steps_default: 16,
        loras: "a=D:\\a.safetensors".to_string(),
        lora_defaults: "a:0.7".to_string(),
        extra_args: String::new(),
    };
    let json = serde_json::to_string(&with_profile).unwrap();
    let roundtrip: ImageModelProfile = serde_json::from_str(&json).unwrap();
    assert_eq!(roundtrip, with_profile);
}

#[tokio::test]
async fn test_manager_initial_image_status() {
    let manager = GufoManager::new();
    let img_status = manager.get_sidecar_status(EngineRole::Image, None).await;
    assert_eq!(img_status.state, ServerStateEnum::Stopped);
    assert_eq!(img_status.port, 12225);
    assert_eq!(img_status.endpoint, "http://127.0.0.1:12225/v1");
    assert_eq!(img_status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));
    let stopped = manager.stop_sidecar(EngineRole::Image, None).await.unwrap();
    assert_eq!(stopped.state, ServerStateEnum::Stopped);
}

#[test]
fn test_build_rerank_sidecar_args() {
    let rr_cfg = RerankServerConfig {
        auto_start: true,
        model_path: "qwen3-reranker-0.6b".to_string(),
        served_model_name: "Qwen3-Reranker-0.6B".to_string(),
        port: 12226,
        max_request_bytes: 16_777_216,
        extra_args: "--log-level debug".to_string(),
    };
    let args = build_rerank_sidecar_args(&rr_cfg, Path::new("qwen3-reranker-0.6b"));
    assert_eq!(args[0], "serve");
    assert_eq!(args[1], "rerank");
    let joined = args.join(" ");
    assert!(joined.contains("--host 127.0.0.1"));
    assert!(joined.contains("--port 12226"));
    assert!(joined.contains("--max-request-bytes 16777216"));
    assert!(joined.contains("--model qwen3-reranker-0.6b"));
    assert!(joined.contains("--served-model-name Qwen3-Reranker-0.6B"));
    assert!(joined.contains("--log-level debug"));
    assert!(!args.contains(&"--sessions".to_string()));
}

#[test]
fn test_rerank_server_default_config_and_legacy_deser() {
    let cfg: GufoServerConfig = serde_json::from_str(r#"{"port":12223}"#).unwrap();
    assert_eq!(cfg.rerank_server.port, 12226);
    assert_eq!(cfg.rerank_server.model_path, "qwen3-reranker-0.6b");
    assert_eq!(cfg.rerank_server.served_model_name, "Qwen3-Reranker-0.6B");
    assert_eq!(cfg.rerank_server.max_request_bytes, 16_777_216);
    assert!(!cfg.rerank_server.auto_start);
}

#[tokio::test]
async fn test_manager_initial_rerank_status() {
    let manager = GufoManager::new();
    let rr_status = manager.get_sidecar_status(EngineRole::Rerank, None).await;
    assert_eq!(rr_status.state, ServerStateEnum::Stopped);
    assert_eq!(rr_status.port, 12226);
    assert_eq!(rr_status.endpoint, "http://127.0.0.1:12226/v1");
    assert_eq!(rr_status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));
    let stopped = manager.stop_sidecar(EngineRole::Rerank, None).await.unwrap();
    assert_eq!(stopped.state, ServerStateEnum::Stopped);
}

#[test]
fn test_build_embedding_sidecar_args() {
    let emb_cfg = EmbeddingServerConfig {
        auto_start: true,
        model_path: "embeddinggemma-2".to_string(),
        served_model_name: "EmbeddingGemma-2".to_string(),
        port: 12224,
        max_request_bytes: 16_777_216,
        default_prompt_name: "Retrieval-document".to_string(),
        npu: true,
        extra_args: "--log-level debug".to_string(),
    };
    let args = build_embedding_sidecar_args(&emb_cfg, Path::new("embeddinggemma-2"));
    assert_eq!(args[0], "serve");
    assert_eq!(args[1], "embedding");
    let joined = args.join(" ");
    assert!(joined.contains("--host 127.0.0.1"));
    assert!(joined.contains("--port 12224"));
    assert!(joined.contains("--max-request-bytes 16777216"));
    assert!(joined.contains("--model embeddinggemma-2"));
    assert!(joined.contains("--served-model-name EmbeddingGemma-2"));
    assert!(joined.contains("--default-prompt-name Retrieval-document"));
    assert!(args.contains(&"--npu".to_string()));
    assert!(joined.contains("--log-level debug"));
    assert!(!args.contains(&"--sessions".to_string()));

    let minimal_cfg = EmbeddingServerConfig::default();
    let minimal_args = build_embedding_sidecar_args(&minimal_cfg, Path::new("embeddinggemma-2"));
    assert!(!minimal_args.contains(&"--default-prompt-name".to_string()));
    assert!(!minimal_args.contains(&"--npu".to_string()));
}

#[test]
fn test_embedding_server_default_config_and_legacy_deser() {
    let cfg: GufoServerConfig = serde_json::from_str(r#"{"port":12223}"#).unwrap();
    assert_eq!(cfg.embedding_server.port, 12224);
    assert_eq!(cfg.embedding_server.model_path, "embeddinggemma-2");
    assert_eq!(cfg.embedding_server.served_model_name, "EmbeddingGemma-2");
    assert_eq!(cfg.embedding_server.max_request_bytes, 16_777_216);
    assert_eq!(cfg.embedding_server.default_prompt_name, "");
    assert!(!cfg.embedding_server.npu);
    assert!(!cfg.embedding_server.auto_start);
}

#[tokio::test]
async fn test_manager_initial_embedding_status() {
    let manager = GufoManager::new();
    let emb_status = manager.get_sidecar_status(EngineRole::Embedding, None).await;
    assert_eq!(emb_status.state, ServerStateEnum::Stopped);
    assert_eq!(emb_status.port, 12224);
    assert_eq!(emb_status.endpoint, "http://127.0.0.1:12224/v1");
    assert_eq!(emb_status.https_endpoint.as_deref(), Some("https://127.0.0.1:12443/v1"));
    let stopped = manager.stop_sidecar(EngineRole::Embedding, None).await.unwrap();
    assert_eq!(stopped.state, ServerStateEnum::Stopped);
}

#[test]
fn test_engine_http_port_only_listens_on_loopback() {
    let dir = crate::config_file::tests::temp_dir("engine_http_host");
    let model = dir.to_string_lossy().to_string();
    let mut cfg = GufoServerConfig::default();
    cfg.image_server.model_path = model.clone();
    cfg.rerank_server.model_path = model.clone();
    cfg.embedding_server.model_path = model.clone();
    cfg.asr_server.model_path = model.clone();
    cfg.tts_server.model_path = model.clone();
    cfg.music_server.model_path = model;
    cfg.music_server.job_root = dir.join("jobs").to_string_lossy().to_string();

    for host in ["0.0.0.0", "", "::", "192.168.1.50", "127.0.0.1"] {
        for (api_key, https_enabled) in [("", true), ("", false), ("sk-test", true), ("sk-test", false)] {
            cfg.host = host.to_string();
            cfg.api_key = api_key.to_string();
            cfg.https_enabled = https_enabled;
            let mut commands = vec![build_args(&cfg, Path::new("model.gguf"), None, None, None)];
            commands.extend(
                EngineRole::sidecars()
                    .map(|role| prepare_sidecar(role, &cfg, None, false).unwrap().args),
            );
            for args in commands {
                let index = args.iter().position(|arg| arg == "--host").unwrap();
                assert_eq!(args[index + 1], "127.0.0.1", "{host}: {args:?}");
                assert!(!overrides_engine_host(&args));
            }
        }
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn test_extra_args_cannot_override_engine_host() {
    for (extra_args, overrides) in [
        ("--host 0.0.0.0", true),
        ("--log-level debug --host=0.0.0.0", true),
        ("--log-level debug", false),
        ("--hostname x", false),
    ] {
        let cfg = GufoServerConfig { extra_args: extra_args.to_string(), ..Default::default() };
        let args = build_args(&cfg, Path::new("model.gguf"), None, None, None);
        assert_eq!(overrides_engine_host(&args), overrides, "{extra_args}");
    }
}

#[tokio::test]
async fn test_lan_address_only_applies_to_https() {
    let manager = GufoManager::new();
    {
        let mut cfg = manager.shared.config.lock().await;
        cfg.host = "192.168.1.50".to_string();
        cfg.api_key = "sk-test".to_string();
    }
    let status = manager.get_status(None).await;
    assert_eq!(status.endpoint, "http://127.0.0.1:12223/v1");
    assert_eq!(status.https_endpoint.as_deref(), Some("https://192.168.1.50:12443/v1"));
    let image = manager.get_sidecar_status(EngineRole::Image, None).await;
    assert_eq!(image.endpoint, "http://127.0.0.1:12225/v1");
    assert_eq!(image.https_endpoint.as_deref(), Some("https://192.168.1.50:12443/v1"));

    // 代理轉送時也連到本機，而不是設定的位址
    manager.shared.runtime_mutex(EngineRole::Image).lock().await.state = ServerStateEnum::Running;
    manager.shared.refresh_proxy_routes_and_shutdown_if_idle(None).await;
    let routes = manager.shared.proxy_routes.read().unwrap().clone();
    assert_eq!(routes.get(EngineRole::Image), Some(("127.0.0.1".to_string(), 12225)));
}

#[test]
fn test_build_args_dflash2_file_and_builtin() {
    let qwen27 = GufoServerConfig {
        model_family: "qwen3.8-27b".to_string(),
        served_model_name: "qwen3.8-27b".to_string(),
        context: 409_600,
        yarn_mode: "auto".to_string(),
        speculative: "dflash2".to_string(),
        ..Default::default()
    };
    let file_args = build_args(
        &qwen27,
        Path::new(r"D:\Models\Qwen3.8-27B.gguf"),
        Some(SpeculativeArg::Dflash2(Path::new(r"D:\Models\dflash2.gguf"))),
        None,
        None,
    );
    let file_joined = file_args.join(" ");
    assert!(file_joined.contains(r"--speculative dflash2 --dflash-model D:\Models\dflash2.gguf"));
    assert!(!file_args.contains(&"--enable-yarn".to_string()));

    let builtin_args = build_args(
        &qwen27,
        Path::new("qwen27-q4"),
        Some(SpeculativeArg::Dflash2Builtin),
        None,
        None,
    );
    let builtin_joined = builtin_args.join(" ");
    assert!(builtin_joined.contains("--speculative dflash2"));
    assert!(!builtin_args.contains(&"--dflash-model".to_string()));

    let ds = GufoServerConfig {
        model_family: "deepseek-v4-flash".to_string(),
        served_model_name: "deepseek4".to_string(),
        context: 409_600,
        yarn_mode: "auto".to_string(),
        speculative: "dspark".to_string(),
        ..Default::default()
    };
    let ds_args = build_args(
        &ds,
        Path::new("deepseek4"),
        Some(SpeculativeArg::DsparkBuiltin),
        None,
        None,
    );
    let ds_joined = ds_args.join(" ");
    assert!(ds_joined.contains("--speculative dspark"));
    assert!(!ds_args.contains(&"--dspark-model".to_string()));
    assert!(!ds_args.contains(&"--enable-yarn".to_string()));
}

#[test]
fn test_parse_gufo_diagnose_gpu_info() {
    let halo_json = r#"info: probing...
{"inventory":{"gpu":{"name":"AMD Radeon(TM) 8060S Graphics","architecture":"gfx1151"}}}"#;
    assert_eq!(
        parse_gufo_diagnose_gpu_info(halo_json),
        (
            Some("gfx1151".to_string()),
            Some("AMD Radeon(TM) 8060S Graphics".to_string()),
            Some("AMD Strix Halo (gfx1151)".to_string())
        )
    );

    let point_json = r#"{"fingerprint":{"canonical":{"gpuArchitecture":"gfx1150","gpuName":"AMD Radeon 890M"}}}"#;
    assert_eq!(
        parse_gufo_diagnose_gpu_info(point_json),
        (
            Some("gfx1150".to_string()),
            Some("AMD Radeon 890M".to_string()),
            Some("AMD Strix Point (gfx1150)".to_string())
        )
    );

    let other_json = r#"{"checks":[{"details":{"architecture":"gfx1100","name":"AMD Radeon RX 7900 XTX"}}]}"#;
    assert_eq!(
        parse_gufo_diagnose_gpu_info(other_json),
        (
            Some("gfx1100".to_string()),
            Some("AMD Radeon RX 7900 XTX".to_string()),
            Some("AMD Radeon RX 7900 XTX (gfx1100)".to_string())
        )
    );

    assert_eq!(parse_gufo_diagnose_gpu_info("not json"), (None, None, None));

    let gorgon_halo = r#"{"inventory":{"cpu":{"modelName":"AMD Ryzen AI Max+ PRO 495"},"gpu":{"name":"AMD Radeon(TM) 8065S Graphics","architecture":"gfx1151"}}}"#;
    assert_eq!(
        parse_gufo_diagnose_gpu_info(gorgon_halo),
        (
            Some("gfx1151".to_string()),
            Some("AMD Radeon(TM) 8065S Graphics".to_string()),
            Some("AMD Gorgon Halo (gfx1151)".to_string())
        )
    );

    let gorgon_point = r#"{"fingerprint":{"canonical":{"cpuModel":"AMD Ryzen AI 9 HX 476","gpuArchitecture":"gfx1150","gpuName":"AMD Radeon 890M"}}}"#;
    assert_eq!(
        parse_gufo_diagnose_gpu_info(gorgon_point),
        (
            Some("gfx1150".to_string()),
            Some("AMD Radeon 890M".to_string()),
            Some("AMD Gorgon Point (gfx1150)".to_string())
        )
    );
}

#[test]
fn test_build_args_speculative_off_and_nemochonk_no_auto_yarn() {
    let cfg = GufoServerConfig {
        model_family: "nemochonk-nano-95b-a7b".to_string(),
        served_model_name: "nemochonk-nano-95b-a7b".to_string(),
        context: 1_048_576,
        yarn_mode: "auto".to_string(),
        speculative: "off".to_string(),
        ..Default::default()
    };
    let args = build_args(
        &cfg,
        Path::new("nemochonk-nano-95b-a7b-q4"),
        Some(SpeculativeArg::Off),
        None,
        None,
    );
    let joined = args.join(" ");
    assert!(joined.contains("--speculative off"));
    assert!(!args.contains(&"--enable-yarn".to_string()));
}

#[test]
fn test_qwythos_uses_builtin_mtp_without_auto_yarn() {
    assert!(has_builtin_mtp("qwythos-9b"));
    assert!(has_builtin_mtp("qwen4-35b-a3b"));
    assert!(!has_builtin_mtp("qwen3.8-flash-next"));
    assert!(!has_builtin_mtp("custom"));

    let cfg = GufoServerConfig {
        model_family: "qwythos-9b".to_string(),
        served_model_name: "qwythos-9b".to_string(),
        context: 409_600,
        yarn_mode: "auto".to_string(),
        extra_args: "--cache-ram-bytes off".to_string(),
        ..Default::default()
    };
    let args = build_args(
        &cfg,
        Path::new("Qwythos-9B-abliterated-Q8_0"),
        Some(SpeculativeArg::MtpBuiltin),
        None,
        None,
    );
    let joined = args.join(" ");
    assert!(joined.contains("--model Qwythos-9B-abliterated-Q8_0"));
    assert!(joined.contains("--speculative mtp"));
    assert!(joined.ends_with("--cache-ram-bytes off"));
    for flag in ["--mtp-model", "--mmproj", "--enable-yarn"] {
        assert!(!args.contains(&flag.to_string()), "{flag}");
    }
}

#[test]
fn test_parse_ready_jobs_busy() {
    assert!(!parse_ready_jobs_busy(r#"{"status":"ready","model":"yue2-3b"}"#));
    assert!(!parse_ready_jobs_busy(r#"{"status":"ready","jobs_queued":0,"jobs_running":0}"#));
    assert!(parse_ready_jobs_busy(r#"{"status":"ready","jobs_queued":1,"jobs_running":0}"#));
    assert!(parse_ready_jobs_busy(r#"{"status":"ready","jobs_queued":0,"jobs_running":1}"#));
    assert!(!parse_ready_jobs_busy("not json"));
}

#[tokio::test]
#[ignore]
async fn smoke_live_inspect_gufo_binary_detects_gpu_and_extensions() {
    let bin = std::env::var("GUFO_BIN")
        .unwrap_or_else(|_| r"D:\Agents\gufo-v0.40.0\gufo.exe".to_string());
    let info = GufoManager::inspect_binary(&bin)
        .await
        .expect("inspect_binary should succeed");
    assert!(info.supports_deepseek4, "supports_deepseek4");
    assert!(info.supports_qwen27, "supports_qwen27");
    assert!(info.supports_embedding_gemma2, "supports_embedding_gemma2");
    assert!(info.gpu_arch.is_some(), "gpu_arch should be detected");
    assert!(info.gpu_family_label.is_some(), "gpu_family_label should be set");
}

#[test]
fn test_build_asr_sidecar_args() {
    let cfg = AsrServerConfig {
        auto_start: false,
        model_path: "qwen3-asr".to_string(),
        mmproj_path: "".to_string(),
        served_model_name: "Qwen3-ASR-1.7B".to_string(),
        port: 12227,
        context: 1024,
        max_request_bytes: 67_108_864,
        npu: true,
        extra_args: "--log-level debug".to_string(),
    };
    let args = build_asr_sidecar_args(&cfg, Path::new("qwen3-asr"), None);
    let joined = args.join(" ");
    assert!(joined.starts_with("serve asr --host 127.0.0.1 --port 12227"));
    assert!(joined.contains("--model qwen3-asr --served-model-name Qwen3-ASR-1.7B"));
    assert!(joined.contains("--context 1024"));
    assert!(joined.contains("--npu"));
    assert!(joined.contains("--log-level debug"));
}

#[test]
fn test_build_tts_sidecar_args_with_voices() {
    let cfg = TtsServerConfig {
        auto_start: false,
        model_path: "qwen3-tts".to_string(),
        mmproj_path: "".to_string(),
        served_model_name: "Qwen3-TTS-1.7B".to_string(),
        port: 12228,
        context: 4096,
        max_request_bytes: 16_777_216,
        default_voice: "narrator".to_string(),
        voices: "# comment\nnarrator=voices/narrator.wav\nassistant = voices/assistant.wav".to_string(),
        voice_langs: "narrator=zh".to_string(),
        voice_texts: "narrator=你好世界".to_string(),
        npu: true,
        extra_args: "".to_string(),
    };
    let args = build_tts_sidecar_args(
        &cfg,
        Path::new("qwen3-tts"),
        None,
        |rel| PathBuf::from(r"D:\Voices").join(rel),
    );
    let joined = args.join(" ");
    assert!(joined.starts_with("serve tts --host 127.0.0.1 --port 12228"));
    assert!(joined.contains("--context 4096"));
    assert!(joined.contains(r"--voice narrator=D:\Voices\voices/narrator.wav"));
    assert!(joined.contains(r"--voice assistant=D:\Voices\voices/assistant.wav"));
    assert!(joined.contains("--voice-lang narrator=zh"));
    assert!(joined.contains("--voice-text narrator=你好世界"));
    assert!(joined.contains("--npu"));
}

#[test]
fn test_audio_server_default_config_and_legacy_deser() {
    let cfg: GufoServerConfig = serde_json::from_str("{}").expect("legacy empty json");
    assert_eq!(cfg.asr_server.port, 12227);
    assert_eq!(cfg.asr_server.model_path, "qwen3-asr");
    assert_eq!(cfg.asr_server.served_model_name, "Qwen3-ASR-1.7B");
    assert_eq!(cfg.asr_server.context, 1024);
    assert!(!cfg.asr_server.npu);
    assert_eq!(cfg.tts_server.port, 12228);
    assert_eq!(cfg.tts_server.model_path, "qwen3-tts");
    assert_eq!(cfg.tts_server.served_model_name, "Qwen3-TTS-1.7B");
    assert_eq!(cfg.tts_server.context, 4096);
    assert!(!cfg.tts_server.npu);
    assert!(find_sidecar_port_conflict(&cfg, EngineRole::Asr).is_none());
    assert!(find_sidecar_port_conflict(&cfg, EngineRole::Tts).is_none());
}

#[tokio::test]
async fn test_manager_initial_asr_and_tts_status() {
    let manager = GufoManager::new();
    let asr_status = manager.get_sidecar_status(EngineRole::Asr, None).await;
    assert_eq!(asr_status.state, ServerStateEnum::Stopped);
    assert_eq!(asr_status.port, 12227);
    assert_eq!(asr_status.endpoint, "http://127.0.0.1:12227/v1");
    let tts_status = manager.get_sidecar_status(EngineRole::Tts, None).await;
    assert_eq!(tts_status.state, ServerStateEnum::Stopped);
    assert_eq!(tts_status.port, 12228);
    assert_eq!(tts_status.endpoint, "http://127.0.0.1:12228/v1");
    assert_eq!(manager.stop_sidecar(EngineRole::Asr, None).await.unwrap().state, ServerStateEnum::Stopped);
    assert_eq!(manager.stop_sidecar(EngineRole::Tts, None).await.unwrap().state, ServerStateEnum::Stopped);
}

#[test]
fn test_parse_gufo_version_supports_yue2() {
    let with_yue2 = r#"
gufo version 0.42.0 (abcdef0123456789abcdef0123456789abcdef01)
Extension API: 0.3.70
Built extensions:
  yue2 0.1.0 (src/models/yue2)
  provider yue2: available
"#;
    let info = parse_gufo_version_output(with_yue2);
    assert!(info.supports_yue2);
    assert!(info.extensions.contains(&"yue2".to_string()));
    assert!(info.providers.contains(&"yue2".to_string()));
}

#[test]
fn test_build_music_sidecar_args_without_and_with_vae() {
    let cfg = MusicServerConfig {
        extra_args: "--log-level debug".to_string(),
        ..Default::default()
    };
    let args_no_vae = build_music_sidecar_args(
        &cfg,
        Path::new("yue2-3b"),
        None,
        Path::new(r"D:\Jobs\gufo-media-jobs"),
    );
    let joined = args_no_vae.join(" ");
    assert!(joined.starts_with("serve audio-generation --host 127.0.0.1 --port 12229"));
    assert!(joined.contains("--model yue2-3b"));
    assert!(joined.contains("--served-model-name yue2-3b"));
    assert!(!joined.contains("--vae-model"));
    assert!(joined.contains(r"--root D:\Jobs\gufo-media-jobs"));
    assert!(joined.contains("--ttl 3600"));
    assert!(joined.contains("--log-level debug"));

    let args_with_vae = build_music_sidecar_args(
        &cfg,
        Path::new(r"D:\Models\YuE2-3B"),
        Some(Path::new(r"D:\Models\YuE2-Vae")),
        Path::new("gufo-media-jobs"),
    );
    let joined_vae = args_with_vae.join(" ");
    assert!(joined_vae.starts_with("serve audio-generation --host 127.0.0.1 --port 12229"));
    assert!(joined_vae.contains(r"--vae-model D:\Models\YuE2-Vae"));
    assert!(joined_vae.contains("--root gufo-media-jobs"));
    assert!(joined_vae.contains("--ttl 3600"));
}

#[test]
fn test_music_server_default_config_and_legacy_deser() {
    let cfg: GufoServerConfig = serde_json::from_str("{}").expect("legacy empty json");
    assert_eq!(cfg.music_server.port, 12229);
    assert_eq!(cfg.music_server.model_path, "yue2-3b");
    assert_eq!(cfg.music_server.served_model_name, "yue2-3b");
    assert_eq!(cfg.music_server.vae_path, "");
    assert_eq!(cfg.music_server.job_root, "gufo-media-jobs");
    assert_eq!(cfg.music_server.job_ttl_secs, 3600);
    assert!(!cfg.music_server.auto_start);
    assert!(find_sidecar_port_conflict(&cfg, EngineRole::Music).is_none());
}

#[tokio::test]
async fn test_manager_initial_music_status() {
    let manager = GufoManager::new();
    let status = manager.get_sidecar_status(EngineRole::Music, None).await;
    assert_eq!(status.state, ServerStateEnum::Stopped);
    assert_eq!(status.port, 12229);
    assert_eq!(status.served_model_name, "yue2-3b");
    assert_eq!(status.endpoint, "http://127.0.0.1:12229/v1");
    assert_eq!(manager.stop_sidecar(EngineRole::Music, None).await.unwrap().state, ServerStateEnum::Stopped);
}

#[test]
fn test_idle_config_defaults_and_legacy_deser() {
    let defaults = GufoServerConfig::default();
    assert_eq!(defaults.sidecar_idle_unload_minutes, 0);
    assert!(defaults.sidecar_on_demand_wake);

    let legacy: GufoServerConfig = serde_json::from_str("{}").expect("empty legacy json");
    assert_eq!(legacy.sidecar_idle_unload_minutes, 0);
    assert!(legacy.sidecar_on_demand_wake);
}

#[test]
fn test_role_texts() {
    // 前端依日誌開頭的標籤分類，更動時要一併修改 `src/engines/registry.ts`
    let sidecars = [
        ("image", "生圖", "生圖", 12225),
        ("rerank", "重排", "重排", 12226),
        ("embedding", "嵌入", "嵌入", 12224),
        ("asr", "語音辨識", "語音辨識", 12227),
        ("tts", "語音合成", "語音合成", 12228),
        ("music", "音樂", "音樂生成", 12229),
    ];
    let cfg = GufoServerConfig::default();
    for (role, (key, tag, title, port)) in EngineRole::sidecars().zip(sidecars) {
        assert_eq!(role.key(), key);
        assert_eq!(role.label(), format!("Gufo {title}副引擎"));
        assert_eq!(role.log_prefix(), format!("[{tag}] "));
        assert_eq!(role.system_prefix(), format!("[{tag}] "));
        assert_eq!(role.error_prefix(), format!("[{tag}][錯誤]"));
        assert_eq!(role.stop_banner(), format!("[{tag}] 正在停止 Gufo {title}副引擎..."));
        assert_eq!(
            role.stop_adopted_label(),
            format!("[{tag}] 正在停止已接管的 Gufo {title}副引擎")
        );
        assert_eq!(cfg.engine_port(role), port);
    }

    let primary = EngineRole::Primary;
    assert_eq!(primary.label(), "Gufo 推理伺服器");
    assert_eq!(primary.log_prefix(), "");
    assert_eq!(primary.system_prefix(), "[系統] ");
    assert_eq!(primary.error_prefix(), "[錯誤]");
    assert_eq!(
        primary.stop_banner(),
        "[系統] 正在停止 Gufo 推理引擎（先嘗試正常關閉以保存快取）..."
    );
    assert_eq!(primary.stop_adopted_label(), "[系統] 正在停止已接管的 Gufo 伺服器");
}

#[test]
fn test_port_conflict_messages() {
    let conflict = |edit: fn(&mut GufoServerConfig), role| {
        let mut cfg = GufoServerConfig::default();
        edit(&mut cfg);
        find_sidecar_port_conflict(&cfg, role)
    };
    for role in EngineRole::sidecars() {
        assert_eq!(conflict(|_| {}, role), None);
    }
    assert_eq!(
        conflict(|c| c.music_server.port = 0, EngineRole::Music).unwrap(),
        "音樂生成副引擎 Port 不可為 0。"
    );
    assert_eq!(
        conflict(|c| c.asr_server.port = 12443, EngineRole::Asr).unwrap(),
        "語音辨識副引擎 Port (12443) 不可與 HTTPS 代理 Port (12443) 相同，請更換其中一個埠號。"
    );
    assert_eq!(
        conflict(|c| c.tts_server.port = 12223, EngineRole::Tts).unwrap(),
        "語音合成副引擎 Port (12223) 不可與主引擎 Port (12223) 相同，請更換其中一個埠號。"
    );
    assert_eq!(
        conflict(|c| c.image_server.port = 12229, EngineRole::Image).unwrap(),
        "生圖副引擎 Port (12229) 不可與音樂生成副引擎 Port (12229) 相同，請更換其中一個埠號。"
    );
}

#[tokio::test]
async fn test_proxy_routes_follow_engine_state() {
    let manager = GufoManager::new();
    let cfg = manager.get_config().await;
    let route = |role| manager.shared.proxy_routes.read().unwrap().get(role);
    let set_state = async |role, state| {
        manager.shared.runtime_mutex(role).lock().await.state = state;
        manager.shared.refresh_proxy_routes_and_shutdown_if_idle(None).await;
    };
    for role in EngineRole::ALL {
        let published = Some(("127.0.0.1".to_string(), cfg.engine_port(role)));
        set_state(role, ServerStateEnum::Starting).await;
        // 其他引擎要等到就緒才發布，代理才會等待喚醒而不是連到尚未監聽的埠號
        let while_starting = (role == EngineRole::Primary).then(|| published.clone()).flatten();
        assert_eq!(route(role), while_starting);
        set_state(role, ServerStateEnum::Running).await;
        assert_eq!(route(role), published);
        set_state(role, ServerStateEnum::Stopped).await;
        assert_eq!(route(role), None);
    }
}

#[tokio::test]
async fn test_engine_status_json_matches_frontend_type() {
    let manager = GufoManager::new();
    *manager.shared.config.lock().await = GufoServerConfig::default();
    let rerank = manager.get_sidecar_status(EngineRole::Rerank, None).await;
    let expected = serde_json::json!({
        "role": "rerank",
        "state": "stopped",
        "pid": null,
        "port": 12226,
        "host": "127.0.0.1",
        "served_model_name": "Qwen3-Reranker-0.6B",
        "endpoint": "http://127.0.0.1:12226/v1",
        "https_endpoint": "https://127.0.0.1:12443/v1",
        "uptime_secs": 0,
        "error_message": null,
        "idle_secs": 0,
        "idle_unloaded": false,
        "in_flight_requests": 0,
    });
    assert_eq!(serde_json::to_value(rerank).unwrap(), expected);

    let image = manager.get_sidecar_status(EngineRole::Image, None).await;
    assert_eq!(image.model_family.as_deref(), Some("qwen-image-2.1-turbo"));
    assert!(manager.stop_sidecar(EngineRole::Primary, None).await.is_err());
}

#[test]
fn test_prepare_sidecar_checks_binary_model_and_args() {
    let dir = crate::config_file::tests::temp_dir("prepare_sidecar");
    let model = dir.to_string_lossy().to_string();
    let missing = dir.join("missing").to_string_lossy().to_string();
    let mut cfg = GufoServerConfig::default();
    cfg.image_server.model_path = model.clone();
    cfg.rerank_server.model_path = model.clone();
    cfg.embedding_server.model_path = model.clone();
    cfg.asr_server.model_path = model.clone();
    cfg.tts_server.model_path = model.clone();
    cfg.music_server.model_path = model.clone();
    cfg.music_server.job_root = dir.join("jobs").to_string_lossy().to_string();
    let unsupported = parse_gufo_version_output("gufo version 0.30.0 (0000000)");

    for role in EngineRole::sidecars() {
        // 查不到版本資訊時不阻擋啟動
        let launch = prepare_sidecar(role, &cfg, None, false).unwrap();
        assert!(launch.args.contains(&model), "{role:?}: {:?}", launch.args);
        let port = cfg.engine_port(role).to_string();
        assert!(launch.args.contains(&port), "{role:?}: {:?}", launch.args);
        assert_eq!(launch.model_notice, None);
        assert_eq!(launch.notes.len(), usize::from(role == EngineRole::Music));

        let err = prepare_sidecar(role, &cfg, Some(&unsupported), false).unwrap_err();
        assert!(err.starts_with("目前偵測到的 Gufo (v0.30.0) 尚未"), "{err}");
    }
    assert!(dir.join("jobs").is_dir());
    assert!(prepare_sidecar(EngineRole::Primary, &cfg, None, false).is_err());

    // 與大型對話模型同時執行時提醒記憶體用量
    cfg.model_family = "qwen3.8-flash-next".to_string();
    let notes = |active| prepare_sidecar(EngineRole::Image, &cfg, None, active).unwrap().notes;
    assert!(notes(false).is_empty());
    assert!(notes(true)[0].starts_with("[警告] 主引擎目前運行 Qwen3.8-Flash-Next"));

    cfg.asr_server.mmproj_path = missing.clone();
    cfg.music_server.vae_path = missing.clone();
    cfg.rerank_server.model_path = missing.clone();
    let error = |role| prepare_sidecar(role, &cfg, None, false).unwrap_err();
    assert_eq!(error(EngineRole::Asr), format!("找不到 ASR mmproj 檔案：{missing}"));
    assert_eq!(error(EngineRole::Music), format!("找不到 YuE2 VAE 解碼器目錄：{missing}"));
    assert_eq!(error(EngineRole::Rerank), format!("找不到重排模型目錄：{missing}"));

    let _ = std::fs::remove_dir_all(dir);
}

#[tokio::test]
async fn test_engine_process_snapshot_labels() {
    let manager = GufoManager::new();
    let rows: Vec<(String, String, u16)> = manager
        .get_engine_process_snapshots()
        .await
        .into_iter()
        .map(|(key, label, _, _, port)| (key, label, port))
        .collect();
    let expected = [
        ("primary", "語言引擎 (LLM)", 12223),
        ("image", "生圖引擎", 12225),
        ("rerank", "重排引擎", 12226),
        ("embedding", "嵌入引擎", 12224),
        ("asr", "語音辨識 (ASR)", 12227),
        ("tts", "語音合成 (TTS)", 12228),
        ("music", "音樂生成 (YuE2)", 12229),
    ]
    .map(|(key, label, port)| (key.to_string(), label.to_string(), port));
    assert_eq!(rows, expected);
}

#[tokio::test]
async fn test_primary_image_model_check_releases_primary_lock() {
    let manager = GufoManager::new();
    manager.shared.runtime_mutex(EngineRole::Primary).lock().await.state = ServerStateEnum::Running;
    let llm = GufoServerConfig::default();
    let image = GufoServerConfig {
        model_family: "qwen-image-2.1".to_string(),
        ..GufoServerConfig::default()
    };
    assert!(!manager.primary_serves_image_model(&llm).await);

    // 啟動生圖引擎被拒絕後的失敗處理會再次鎖定主引擎，檢查時若仍持有鎖就會永遠等待
    tokio::time::timeout(Duration::from_secs(2), async {
        if manager.primary_serves_image_model(&image).await {
            manager.shared.refresh_proxy_routes_and_shutdown_if_idle(None).await;
        } else {
            panic!("主引擎正在執行影像模型");
        }
    })
    .await
    .expect("主引擎的鎖沒有釋放");
}

#[test]
fn test_should_idle_unload_role_rules() {
    let manager = GufoManager::new();
    let now_ms = now_unix_millis();
    let ten_min_ago = now_ms.saturating_sub(600_000);

    // Primary 永不自動卸載
    manager.shared.slot(EngineRole::Primary).last_activity_ms.store(ten_min_ago, Ordering::Relaxed);
    assert_eq!(
        manager.shared.should_idle_unload_role_with_state(
            EngineRole::Primary,
            &ServerStateEnum::Running,
            false,
            5 * 60,
            now_ms,
        ),
        None
    );

    // Sidecar: 已達逾時且無進行中請求 → 允許卸載
    manager.shared.slot(EngineRole::Image).last_activity_ms.store(ten_min_ago, Ordering::Relaxed);
    assert!(
        manager
            .shared
            .should_idle_unload_role_with_state(
                EngineRole::Image,
                &ServerStateEnum::Running,
                false,
                5 * 60,
                now_ms,
            )
            .is_some()
    );

    // timeout == 0 → 停用
    assert_eq!(
        manager.shared.should_idle_unload_role_with_state(
            EngineRole::Image,
            &ServerStateEnum::Running,
            false,
            0,
            now_ms,
        ),
        None
    );

    // adopted 外部接管 → 永不自動卸載
    assert_eq!(
        manager.shared.should_idle_unload_role_with_state(
            EngineRole::Image,
            &ServerStateEnum::Running,
            true,
            5 * 60,
            now_ms,
        ),
        None
    );

    // in_flight > 0 → 禁止卸載；guard drop 後恢復可卸載
    {
        let _guard = manager.shared.begin_role_request(EngineRole::Image);
        assert_eq!(
            manager.shared.should_idle_unload_role_with_state(
                EngineRole::Image,
                &ServerStateEnum::Running,
                false,
                5 * 60,
                now_ms,
            ),
            None
        );
    }
    manager.shared.slot(EngineRole::Image).last_activity_ms.store(ten_min_ago, Ordering::Relaxed);
    assert!(
        manager
            .shared
            .should_idle_unload_role_with_state(
                EngineRole::Image,
                &ServerStateEnum::Running,
                false,
                5 * 60,
                now_ms,
            )
            .is_some()
    );
}

/// 工作台直接連到引擎，不經過代理；生圖時間超過閒置時間時，不可在途中卸載引擎。
#[test]
fn test_idle_unload_waits_for_requests_seen_only_in_engine_log() {
    let role = EngineRole::Image;
    let manager = GufoManager::new();
    let shared = &manager.shared;
    let now_ms = now_unix_millis();
    let can_unload = || {
        shared.slot(role).last_activity_ms.store(now_ms - 600_000, Ordering::Relaxed);
        shared
            .should_idle_unload_role_with_state(role, &ServerStateEnum::Running, false, 5 * 60, now_ms)
            .is_some()
    };
    let received = |id: &str| {
        format!(
            "2026-12-24 10:30:11 [INFO] [http] request={id} event=received method=POST path=/v1/images/edits body_bytes=26"
        )
    };
    let completed = |id: &str| {
        format!(
            "2026-12-24 10:35:11 [WARN] [http] request={id} event=completed method=POST path=/v1/images/edits status=400 duration_ms=1.3 outcome=completed"
        )
    };

    let first = shared.next_generation_for(role);
    assert!(can_unload());
    shared.track_logged_request(role, first, &received("r2"));
    shared.track_logged_request(role, first, &received("r3"));
    shared.track_logged_request(role, first, "[INFO] [image] request=r2 event=generated mode=edit");
    assert_eq!(shared.role_in_flight(role), 2);
    assert!(!can_unload());

    // 經由代理的請求同時出現在兩邊，不可重複計算
    {
        let _guard = shared.begin_role_request(role);
        assert_eq!(shared.role_in_flight(role), 2);
    }

    // 沒有對應「收到」的完成紀錄（例如內容過大）不影響計數
    shared.track_logged_request(role, first, &completed("r9"));
    shared.track_logged_request(role, first, &completed("r2"));
    assert!(!can_unload());
    shared.track_logged_request(role, first, &completed("r3"));
    assert!(can_unload());

    // 引擎重新啟動後，前一次未完成的請求不可再阻擋卸載，編號也會重新開始
    shared.track_logged_request(role, first, &received("r4"));
    let second = shared.next_generation_for(role);
    assert_eq!(shared.role_in_flight(role), 0);
    shared.track_logged_request(role, second, &received("r4"));
    shared.track_logged_request(role, first, &completed("r4"));
    assert_eq!(shared.role_in_flight(role), 1);
}

#[test]
fn test_is_sidecar_activity_log_line() {
    assert!(!is_sidecar_activity_log_line("GET /ready 200 OK"));
    assert!(!is_sidecar_activity_log_line("GET /health 200 OK"));
    assert!(!is_sidecar_activity_log_line("model loaded successfully"));
    assert!(is_sidecar_activity_log_line("POST /v1/images/generations 200"));
    assert!(is_sidecar_activity_log_line("GET /sdapi/v1/loras 200"));
    assert!(is_sidecar_activity_log_line("POST /v1/rerank 200"));
    assert!(is_sidecar_activity_log_line("POST /v2/rerank 200"));
    assert!(is_sidecar_activity_log_line("POST /v1/embeddings 200"));
    assert!(is_sidecar_activity_log_line("POST /v1/audio/transcriptions 200"));
    assert!(is_sidecar_activity_log_line("POST /v1/audio/speech 200"));
}

#[test]
fn test_endpoint_matches_local_ports() {
    assert!(endpoint_matches_local_ports("http://127.0.0.1:12224/v1", &[12224]));
    assert!(endpoint_matches_local_ports("https://localhost:12443/v1", &[12443]));
    assert!(endpoint_matches_local_ports("http://[::1]:12226/v1/rerank", &[12226]));
    assert!(!endpoint_matches_local_ports("http://127.0.0.1:12225/v1", &[12224]));
    assert!(!endpoint_matches_local_ports("https://api.openai.com:443/v1", &[443]));
    assert!(!endpoint_matches_local_ports("not-a-url", &[12224]));
}

#[test]
fn test_resolve_managed_or_local_dir_fallback() {
    let base = std::env::temp_dir().join(format!(
        "gufo_managed_fallback_test_{}_{}",
        std::process::id(),
        now_unix_millis()
    ));
    let _ = std::fs::remove_dir_all(&base);
    let managed_root = base.join("managed");
    let local_valid = base.join("local_valid");
    let local_incomplete = base.join("local_incomplete");

    std::fs::create_dir_all(&local_valid).unwrap();
    std::fs::write(local_valid.join("model_index.json"), "{}").unwrap();
    std::fs::create_dir_all(&local_incomplete).unwrap();

    // 1. 託管目錄未安裝，但本機候選目錄含 marker 檔 → 自動回退本機目錄
    let candidates = vec![local_incomplete.clone(), local_valid.clone()];
    let (resolved, notice) = super::sidecars::resolve_managed_or_local_dir_with_root(
        "qwen-image-2.1-turbo",
        Some(&managed_root),
        &candidates,
        "model_index.json",
    );
    assert_eq!(resolved, local_valid);
    assert!(notice.as_deref().is_some_and(|m| m.contains("已自動改用本機目錄")));

    // 2. 託管目錄已存在且非空 → 優先維持託管 ID
    let installed_dir = managed_root.join("qwen-image-2.1-turbo");
    std::fs::create_dir_all(&installed_dir).unwrap();
    std::fs::write(installed_dir.join("model_index.json"), "{}").unwrap();
    let (resolved, notice) = super::sidecars::resolve_managed_or_local_dir_with_root(
        "qwen-image-2.1-turbo",
        Some(&managed_root),
        &candidates,
        "model_index.json",
    );
    assert_eq!(resolved, PathBuf::from("qwen-image-2.1-turbo"));
    assert!(notice.is_none());

    // 3. 兩者皆不存在（或缺少 marker 檔）→ 維持原本託管 ID
    let (resolved, notice) = super::sidecars::resolve_managed_or_local_dir_with_root(
        "qwen-image-2.1",
        Some(&managed_root),
        std::slice::from_ref(&local_incomplete),
        "model_index.json",
    );
    assert_eq!(resolved, PathBuf::from("qwen-image-2.1"));
    assert!(notice.is_none());

    let _ = std::fs::remove_dir_all(&base);
}

#[test]
fn test_image_model_location() {
    let base = std::env::temp_dir().join(format!("gufo_image_location_{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    let store = base.join("store");
    let installed = store.join("qwen-image-2.1-turbo");
    std::fs::create_dir_all(&installed).unwrap();
    std::fs::write(installed.join("model_index.json"), "{}").unwrap();

    let mut cfg = GufoServerConfig {
        model_store_dir: store.to_string_lossy().to_string(),
        models_root: base.join("none").to_string_lossy().to_string(),
        ..GufoServerConfig::default()
    };
    // 官方模型只設定 ID，實際位置在模型庫
    cfg.image_server.model_path = "qwen-image-2.1-turbo".to_string();
    assert_eq!(super::sidecars::image_model_location(&cfg), Some(installed.clone()));
    cfg.image_server.model_path = "qwen-image-2.1".to_string();
    assert_eq!(super::sidecars::image_model_location(&cfg), None);

    cfg.image_server.model_path = installed.to_string_lossy().to_string();
    assert_eq!(super::sidecars::image_model_location(&cfg), Some(installed));
    cfg.image_server.model_path = base.join("missing").to_string_lossy().to_string();
    assert_eq!(super::sidecars::image_model_location(&cfg), None);
    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn test_save_config_applies_only_after_disk_write_succeeds() {
    let base = std::env::temp_dir().join(format!(
        "gufo_save_config_test_{}_{}",
        std::process::id(),
        now_unix_millis()
    ));
    std::fs::create_dir_all(&base).unwrap();
    let blocker = base.join("not_a_directory");
    std::fs::write(&blocker, "x").unwrap();

    let manager = GufoManager::new();
    let before = manager.get_config().await;
    let updated = GufoServerConfig {
        port: before.port.wrapping_add(1),
        ..before.clone()
    };

    // 上層路徑是檔案，無法建立目錄 → 寫入失敗，記憶體設定必須維持原值
    let failed = manager
        .save_config_to(blocker.join("config.json"), None, updated.clone())
        .await;
    assert!(failed.is_err());
    assert_eq!(manager.get_config().await.port, before.port);

    let path = base.join("config.json");
    manager
        .save_config_to(path.clone(), None, updated.clone())
        .await
        .unwrap();
    assert_eq!(manager.get_config().await.port, updated.port);
    let stored: GufoServerConfig =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(stored.port, updated.port);

    let _ = std::fs::remove_dir_all(&base);
}

#[tokio::test]
async fn test_reset_config_backs_up_original_or_changes_nothing() {
    use crate::config_file::tests::{backups, temp_dir};
    let dir = temp_dir("reset");
    let path = dir.join("config.json");
    let customized = GufoServerConfig {
        port: 19999,
        api_key: "test-key".to_string(),
        ..GufoServerConfig::default()
    };
    let manager = GufoManager::new();

    manager
        .save_config_to(path.clone(), None, customized.clone())
        .await
        .unwrap();
    let original = std::fs::read(&path).unwrap();
    let result = manager.reset_config_at(path.clone(), None).await.unwrap();
    assert!(result.backup_name.is_some());
    assert_eq!(backups(&path, "bak"), vec![original]);
    assert_eq!(manager.get_config().await.port, GufoServerConfig::default().port);
    let stored = crate::config_file::load::<GufoServerConfig>(&path).unwrap();
    assert!(stored.api_key.is_empty());

    // 以同名目錄模擬備份失敗：記憶體與磁碟都必須維持原狀
    manager
        .save_config_to(dir.join("other.json"), None, customized)
        .await
        .unwrap();
    let blocked = dir.join("blocked.json");
    std::fs::create_dir(&blocked).unwrap();
    assert!(manager.reset_config_at(blocked.clone(), None).await.is_err());
    assert_eq!(manager.get_config().await.port, 19999);
    assert!(blocked.is_dir());

    // 原本沒有設定檔時不需要備份
    let missing = dir.join("missing.json");
    let result = manager.reset_config_at(missing, None).await.unwrap();
    assert!(result.backup_name.is_none());

    let _ = std::fs::remove_dir_all(dir);
}

/// 以真實的模型資料夾與 GPU 計數器執行整個檢查，不載入模型。以環境變數 `GUFO_IMAGE_MODEL` 指定模型。
#[cfg(windows)]
#[tokio::test]
#[ignore]
async fn test_check_image_memory_on_real_model() {
    let spawn = || {
        Command::new("ping")
            .args(["-n", "20", "127.0.0.1"])
            .stdout(std::process::Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    };
    let manager = GufoManager::new();
    manager.shared.config.lock().await.image_server.model_path =
        std::env::var("GUFO_IMAGE_MODEL").expect("請設定 GUFO_IMAGE_MODEL");
    let monitor = crate::hardware_monitor::HardwareMonitor::new();

    let idle = monitor.check_image_memory(&manager, 1024 * 1024).await.unwrap();
    println!("引擎未執行：{idle:?}");
    assert_eq!((idle.primary_pid, idle.primary_bytes), (None, 0));

    // 以一般程序代替引擎，確認用量歸到正確的角色
    let primary = spawn();
    let primary_pid = primary.id();
    manager.shared.runtime_mutex(EngineRole::Primary).lock().await.child = Some(primary);
    let chatting = monitor.check_image_memory(&manager, 1024 * 1024).await.unwrap();
    println!("對話引擎執行中：{chatting:?}");
    assert_eq!(chatting.primary_pid, primary_pid);
    assert!(chatting.primary_bytes > 0);
    assert_eq!(chatting.required_bytes, idle.required_bytes);

    manager.shared.runtime_mutex(EngineRole::Image).lock().await.child = Some(spawn());
    let both = monitor.check_image_memory(&manager, 1024 * 1024).await.unwrap();
    println!("兩者執行中：{both:?}");
    assert!(both.required_bytes < idle.required_bytes);
}
