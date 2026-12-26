//! 取消生圖或生圖失敗後重新啟動引擎。
//!
//! 舊版 Windows gufo（< v0.45.0）在生圖途中遇到用戶端中斷或任何錯誤（例如記憶體不足）時，
//! 不會釋放模型的鎖，之後的生圖請求都會永遠等待或立刻失敗，而且 `/health` 仍可能回報正常，
//! 只有重新啟動才能復原：<https://github.com/gufo-org/gufo/issues/2377>。
//!
//! Gufo v0.45.0（PR #2393）已修正取消與一般失敗時的鎖定問題；另於 PR #2440 對 GPU context
//! 遺失回傳 `503 device_lost`。因此 v0.45.0 以上版本僅在 `device_lost` 時由前端觸發重新啟動，
//! 舊版仍維持完整重新啟動保護。

use serde::{Deserialize, Serialize};
use std::time::Duration;
use tauri::AppHandle;
use tokio::process::Child;

use super::GufoManager;
use super::config::ServerStateEnum;
use super::runtime::shutdown_child;
use crate::engine_role::EngineRole;

/// 引擎可能正卡在不會釋放的鎖，等再久也不會正常結束；生圖引擎也沒有要保存的快取。
const STOP_TIMEOUT: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageRecovery {
    /// 已重新啟動並就緒。
    Restarted,
    /// 引擎已停止，或已不是當時處理請求的程序。
    NotNeeded,
    /// 引擎不是由本程式啟動，需要使用者自行重新啟動。
    Manual,
}

/// 需要重新啟動的原因，只影響日誌內容。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryReason {
    Cancelled,
    Failed,
}

impl RecoveryReason {
    fn text(self) -> &'static str {
        match self {
            Self::Cancelled => "已取消生圖",
            Self::Failed => "生圖失敗",
        }
    }
}

impl GufoManager {
    /// 重新啟動處理該請求的引擎並等待就緒。`pid` 是送出請求時的引擎程序；
    /// 不相符代表引擎已重新啟動過，不可再次終止。
    pub async fn restart_image_engine(
        &self,
        app: &AppHandle,
        role: EngineRole,
        pid: Option<u32>,
        reason: RecoveryReason,
    ) -> Result<ImageRecovery, String> {
        {
            let _op = self.shared.op_lock_for(role).lock().await;
            let cfg = self.get_config().await;
            let serves_image = match role {
                EngineRole::Image => true,
                EngineRole::Primary => self.primary_serves_image_model(&cfg).await,
                _ => false,
            };
            if !serves_image {
                return Ok(ImageRecovery::NotNeeded);
            }
            let child = match self.take_child_for_restart(role, pid).await {
                Ok(child) => child,
                Err(outcome) => {
                    if outcome == ImageRecovery::Manual {
                        self.shared
                            .log(
                                Some(app),
                                format!(
                                    "{}[警告] {}。這座引擎不是由 Gufo Studio 啟動，若之後的生圖沒有進展或持續失敗，請手動重新啟動引擎。",
                                    role.system_prefix(),
                                    reason.text()
                                ),
                            )
                            .await;
                    }
                    return Ok(outcome);
                }
            };

            self.shared.refresh_proxy_routes_and_shutdown_if_idle(Some(app)).await;
            self.shared.notify_role_state(role, Some(app)).await;
            self.shared
                .log(
                    Some(app),
                    format!(
                        "{}{}，正在重新啟動引擎（目前的 Gufo 在取消或失敗後無法繼續生圖）...",
                        role.system_prefix(),
                        reason.text()
                    ),
                )
                .await;
            let msg = shutdown_child(child, STOP_TIMEOUT).await;
            self.shared.log(Some(app), msg).await;

            if role == EngineRole::Primary {
                self.start_primary(app.clone()).await?;
            } else if let Err(msg) = self.launch_sidecar(app, role, &cfg).await {
                return Err(self.fail_role(role, app, msg).await);
            }
        }
        self.wait_until_running(role, "重新啟動").await?;
        Ok(ImageRecovery::Restarted)
    }

    /// 取出要終止的子程序，並直接進入 `Starting`：等待中的請求與介面會視為載入中，而不是已停止。
    pub(super) async fn take_child_for_restart(
        &self,
        role: EngineRole,
        pid: Option<u32>,
    ) -> Result<Child, ImageRecovery> {
        let mut rt = self.shared.runtime_mutex(role).lock().await;
        if rt.state != ServerStateEnum::Running {
            return Err(ImageRecovery::NotNeeded);
        }
        if rt.adopted {
            return Err(ImageRecovery::Manual);
        }
        let current = rt.child.as_ref().and_then(Child::id);
        if current.is_none() || pid.is_some_and(|expected| current != Some(expected)) {
            return Err(ImageRecovery::NotNeeded);
        }
        let child = rt.child.take().ok_or(ImageRecovery::NotNeeded)?;
        self.shared.next_generation_for(role);
        rt.state = ServerStateEnum::Starting;
        rt.start_time = None;
        rt.error_message = None;
        Ok(child)
    }
}
