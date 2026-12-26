use serde::{Deserialize, Serialize};

use crate::rag::KnowledgeBaseSummary;

#[derive(Debug, Clone)]
pub struct StarterKbDoc {
    pub name: &'static str,
    pub source_key: &'static str,
    pub content: &'static str,
}

#[derive(Debug, Clone)]
pub struct StarterKbPreset {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub category: &'static str,
    pub folder_rel_path: &'static str,
    pub docs: &'static [StarterKbDoc],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StarterKbPresetInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub category: String,
    pub doc_count: usize,
    pub total_chars: usize,
    pub folder_rel_path: String,
    pub doc_names: Vec<String>,
    pub installed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StarterKbInstallResult {
    pub installed_kbs: Vec<KnowledgeBaseSummary>,
    pub total_docs: usize,
    pub total_chunks: usize,
    pub embedded_chunks: usize,
    pub embedding_warning: Option<String>,
}

const GUFO_STUDIO_GUIDE_DOCS: &[StarterKbDoc] = &[
    StarterKbDoc {
        name: "01-engines-and-models.md",
        source_key: "preset://gufo-studio-guide/01-engines-and-models.md",
        content: include_str!("../../knowledge-bases/gufo-studio-guide/01-engines-and-models.md"),
    },
    StarterKbDoc {
        name: "02-projects-incognito-and-import.md",
        source_key: "preset://gufo-studio-guide/02-projects-incognito-and-import.md",
        content: include_str!(
            "../../knowledge-bases/gufo-studio-guide/02-projects-incognito-and-import.md"
        ),
    },
    StarterKbDoc {
        name: "03-security-network-and-storage.md",
        source_key: "preset://gufo-studio-guide/03-security-network-and-storage.md",
        content: include_str!(
            "../../knowledge-bases/gufo-studio-guide/03-security-network-and-storage.md"
        ),
    },
    StarterKbDoc {
        name: "04-troubleshooting-and-memory.md",
        source_key: "preset://gufo-studio-guide/04-troubleshooting-and-memory.md",
        content: include_str!(
            "../../knowledge-bases/gufo-studio-guide/04-troubleshooting-and-memory.md"
        ),
    },
];

const MULTIMODAL_PROMPT_GUIDE_DOCS: &[StarterKbDoc] = &[
    StarterKbDoc {
        name: "01-image-generation-and-editing.md",
        source_key: "preset://multimodal-prompt-guide/01-image-generation-and-editing.md",
        content: include_str!(
            "../../knowledge-bases/multimodal-prompt-guide/01-image-generation-and-editing.md"
        ),
    },
    StarterKbDoc {
        name: "02-music-yue2-and-abc-notation.md",
        source_key: "preset://multimodal-prompt-guide/02-music-yue2-and-abc-notation.md",
        content: include_str!(
            "../../knowledge-bases/multimodal-prompt-guide/02-music-yue2-and-abc-notation.md"
        ),
    },
    StarterKbDoc {
        name: "03-audio-asr-and-tts.md",
        source_key: "preset://multimodal-prompt-guide/03-audio-asr-and-tts.md",
        content: include_str!(
            "../../knowledge-bases/multimodal-prompt-guide/03-audio-asr-and-tts.md"
        ),
    },
];

const API_AND_AGENT_GUIDE_DOCS: &[StarterKbDoc] = &[
    StarterKbDoc {
        name: "01-https-proxy-and-endpoints.md",
        source_key: "preset://api-and-agent-guide/01-https-proxy-and-endpoints.md",
        content: include_str!(
            "../../knowledge-bases/api-and-agent-guide/01-https-proxy-and-endpoints.md"
        ),
    },
    StarterKbDoc {
        name: "02-external-clients-and-agents.md",
        source_key: "preset://api-and-agent-guide/02-external-clients-and-agents.md",
        content: include_str!(
            "../../knowledge-bases/api-and-agent-guide/02-external-clients-and-agents.md"
        ),
    },
    StarterKbDoc {
        name: "03-rag-hybrid-search-and-mcp.md",
        source_key: "preset://api-and-agent-guide/03-rag-hybrid-search-and-mcp.md",
        content: include_str!(
            "../../knowledge-bases/api-and-agent-guide/03-rag-hybrid-search-and-mcp.md"
        ),
    },
];

const WRITING_AND_CODE_TEMPLATE_DOCS: &[StarterKbDoc] = &[
    StarterKbDoc {
        name: "01-writing-lorebook-and-outline.md",
        source_key: "preset://writing-and-code-templates/01-writing-lorebook-and-outline.md",
        content: include_str!(
            "../../knowledge-bases/writing-and-code-templates/01-writing-lorebook-and-outline.md"
        ),
    },
    StarterKbDoc {
        name: "02-writing-style-and-revision.md",
        source_key: "preset://writing-and-code-templates/02-writing-style-and-revision.md",
        content: include_str!(
            "../../knowledge-bases/writing-and-code-templates/02-writing-style-and-revision.md"
        ),
    },
    StarterKbDoc {
        name: "03-code-review-and-handoff.md",
        source_key: "preset://writing-and-code-templates/03-code-review-and-handoff.md",
        content: include_str!(
            "../../knowledge-bases/writing-and-code-templates/03-code-review-and-handoff.md"
        ),
    },
];

pub const STARTER_KB_PRESETS: &[StarterKbPreset] = &[
    StarterKbPreset {
        id: "preset_gufo_studio_guide",
        name: "Gufo Studio 操作手冊與排錯指南",
        description: "7 座引擎與預設埠號、模型來源與家族參數、專案與無痕模式、外部對話匯入、安全網路邊界、虛擬記憶體與常見排錯。",
        category: "系統操作",
        folder_rel_path: "knowledge-bases/gufo-studio-guide",
        docs: GUFO_STUDIO_GUIDE_DOCS,
    },
    StarterKbPreset {
        id: "preset_multimodal_prompt_guide",
        name: "多模態創作提示詞指南（生圖／音樂／語音）",
        description: "Qwen-Image / FLUX Klein / Krea 2 參數與多圖編修、YuE2 音樂 Prompt 與 ABC 記譜法、Qwen3-ASR / Qwen3-TTS 實務技巧。",
        category: "創作提示詞",
        folder_rel_path: "knowledge-bases/multimodal-prompt-guide",
        docs: MULTIMODAL_PROMPT_GUIDE_DOCS,
    },
    StarterKbPreset {
        id: "preset_api_and_agent_guide",
        name: "API 閘道與 Agent 整合速查",
        description: "HTTPS 代理路徑分流與端點表、Claude Code / Continue / Open WebUI / OpenAI SDK 串接、RAG 混合檢索調參與 MCP 安全模型。",
        category: "開發整合",
        folder_rel_path: "knowledge-bases/api-and-agent-guide",
        docs: API_AND_AGENT_GUIDE_DOCS,
    },
    StarterKbPreset {
        id: "preset_writing_and_code_templates",
        name: "寫作與程式開發工作台範本",
        description: "寫作設定集（Lorebook）與大綱範本、文風與修稿檢核、程式碼審查清單與跨工作階段交接摘要範本。",
        category: "工作範本",
        folder_rel_path: "knowledge-bases/writing-and-code-templates",
        docs: WRITING_AND_CODE_TEMPLATE_DOCS,
    },
];

pub fn all_starter_presets() -> &'static [StarterKbPreset] {
    STARTER_KB_PRESETS
}

pub fn find_starter_preset(id: &str) -> Option<&'static StarterKbPreset> {
    STARTER_KB_PRESETS.iter().find(|p| p.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rag::is_valid_id;
    use crate::rag_parser::chunk_structured_text;
    use std::collections::HashSet;

    #[test]
    fn test_starter_presets_metadata_and_chunking() {
        let presets = all_starter_presets();
        assert_eq!(presets.len(), 4);

        let mut seen_ids = HashSet::new();
        for preset in presets {
            assert!(is_valid_id(preset.id), "invalid preset id: {}", preset.id);
            assert!(
                seen_ids.insert(preset.id),
                "duplicate preset id: {}",
                preset.id
            );
            assert!(!preset.name.trim().is_empty());
            assert!(!preset.description.trim().is_empty());
            assert!(!preset.docs.is_empty());

            let mut seen_sources = HashSet::new();
            for doc in preset.docs {
                assert!(
                    seen_sources.insert(doc.source_key),
                    "duplicate source_key: {}",
                    doc.source_key
                );
                assert!(
                    !doc.content.trim().is_empty(),
                    "empty starter doc: {}",
                    doc.name
                );
                let normalized = doc.content.replace("\r\n", "\n");
                let chunks = chunk_structured_text(&normalized, doc.name, "md", 800, 120);
                assert!(!chunks.is_empty(), "no chunks generated for {}", doc.name);
                assert!(
                    chunks[0].contains("[來源："),
                    "first chunk missing heading breadcrumb for {}",
                    doc.name
                );
            }
        }
    }
}
