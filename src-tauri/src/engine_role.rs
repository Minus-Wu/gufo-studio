use serde::{Deserialize, Serialize};

/// 引擎角色。新增引擎時加入列舉、`ALL` 與 `info`，再依編譯錯誤補上設定與啟動方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineRole {
    /// 主引擎（對話）。
    Primary,
    Image,
    Rerank,
    Embedding,
    Asr,
    Tts,
    Music,
}

struct EngineInfo {
    /// 前後端溝通用的名稱，與序列化結果相同。
    key: &'static str,
    /// 功能名稱，用來組成「生圖引擎」等文字。
    title: &'static str,
    /// 日誌開頭的標籤，前端依此分類日誌。
    log_tag: &'static str,
    /// 硬體面板上的名稱。
    telemetry_label: &'static str,
}

impl EngineRole {
    /// 順序有意義：代理的退回順序、`/v1/models` 的合併順序與系統匣選單都依此排列。
    pub const ALL: [Self; 7] = [
        Self::Primary,
        Self::Image,
        Self::Rerank,
        Self::Embedding,
        Self::Asr,
        Self::Tts,
        Self::Music,
    ];

    const fn info(self) -> EngineInfo {
        let (key, title, log_tag, telemetry_label) = match self {
            Self::Primary => ("primary", "對話", "系統", "對話引擎 (LLM)"),
            Self::Image => ("image", "生圖", "生圖", "生圖引擎"),
            Self::Rerank => ("rerank", "重排", "重排", "重排引擎"),
            Self::Embedding => ("embedding", "嵌入", "嵌入", "嵌入引擎"),
            Self::Asr => ("asr", "語音辨識", "語音辨識", "語音辨識 (ASR)"),
            Self::Tts => ("tts", "語音合成", "語音合成", "語音合成 (TTS)"),
            Self::Music => ("music", "音樂生成", "音樂", "音樂生成 (YuE2)"),
        };
        EngineInfo {
            key,
            title,
            log_tag,
            telemetry_label,
        }
    }

    /// 主引擎以外的所有引擎。
    pub fn sidecars() -> impl Iterator<Item = Self> {
        Self::ALL.into_iter().filter(|role| role.is_sidecar())
    }

    pub fn is_sidecar(self) -> bool {
        self != Self::Primary
    }

    pub fn from_key(key: &str) -> Option<Self> {
        let key = key.trim();
        Self::ALL
            .into_iter()
            .find(|role| role.key().eq_ignore_ascii_case(key))
    }

    pub fn key(self) -> &'static str {
        self.info().key
    }

    pub fn title(self) -> &'static str {
        self.info().title
    }

    pub fn telemetry_label(self) -> &'static str {
        self.info().telemetry_label
    }

    /// 錯誤訊息中的名稱，例如「生圖副引擎」。
    pub fn name(self) -> String {
        match self {
            Self::Primary => "主引擎".to_string(),
            _ => format!("{}副引擎", self.title()),
        }
    }

    /// 日誌中的全名，例如「Gufo 生圖副引擎」。
    pub fn label(self) -> String {
        match self {
            Self::Primary => "Gufo 推理伺服器".to_string(),
            _ => format!("Gufo {}", self.name()),
        }
    }

    /// 引擎輸出的日誌前綴；主引擎的輸出不加前綴。
    pub fn log_prefix(self) -> String {
        match self {
            Self::Primary => String::new(),
            _ => self.system_prefix(),
        }
    }

    /// Studio 為該引擎寫入的日誌前綴。
    pub fn system_prefix(self) -> String {
        format!("[{}] ", self.info().log_tag)
    }

    pub fn error_prefix(self) -> String {
        match self {
            Self::Primary => "[錯誤]".to_string(),
            _ => format!("[{}][錯誤]", self.info().log_tag),
        }
    }

    pub fn stop_banner(self) -> String {
        match self {
            Self::Primary => {
                "[系統] 正在停止 Gufo 推理引擎（先嘗試正常關閉以保存快取）...".to_string()
            }
            _ => format!("{}正在停止 {}...", self.system_prefix(), self.label()),
        }
    }

    pub fn stop_adopted_label(self) -> String {
        match self {
            Self::Primary => "[系統] 正在停止已接管的 Gufo 伺服器".to_string(),
            _ => format!("{}正在停止已接管的 {}", self.system_prefix(), self.label()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_all_covers_every_role_in_declaration_order() {
        for (index, role) in EngineRole::ALL.into_iter().enumerate() {
            // 引擎狀態與代理路由以角色作為陣列索引
            assert_eq!(role as usize, index);
            assert_eq!(serde_json::to_value(role).unwrap(), role.key());
            assert_eq!(EngineRole::from_key(role.key()), Some(role));
        }
    }
}
