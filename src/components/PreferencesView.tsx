import React from 'react';
import { Check, CheckCircle2, Laptop, SlidersHorizontal } from 'lucide-react';
import { GufoServerConfig } from '../types';

interface PreferencesViewProps {
  form: GufoServerConfig;
  prefSaved: boolean;
  onPreferenceChange: (field: 'auto_open_gui' | 'auto_start_server', value: boolean) => void;
}

export const PreferencesView: React.FC<PreferencesViewProps> = ({
  form,
  prefSaved,
  onPreferenceChange,
}) => (
  <>
    <div className="config-card">
      <div className="card-title">
        <SlidersHorizontal size={18} color="#10b981" />
        <span>系統啟動偏好設定 (Startup Preferences)</span>
        {prefSaved && (
          <span
            style={{
              fontSize: 12,
              color: '#10b981',
              fontWeight: 500,
              marginLeft: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <Check size={14} /> 已自動儲存偏好
          </span>
        )}
      </div>
      <div className="card-subtitle">
        這些偏好設定隨時皆可直接切換（開關變更時立即自動儲存生效，無須停止伺服器）。
      </div>

      <div className="form-grid single-col" style={{ gap: 14 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 18px',
            backgroundColor: 'var(--bg-primary)',
            borderRadius: 'var(--radius-sm)',
            border: '1px solid var(--border-color)',
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
              啟動後自動顯示主視窗 (Open GUI on Startup)
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
              預設開啟。若關閉，應用程式啟動時將自動縮小隱藏於系統匣 (Tray)，點擊右下角系統匣圖示即可隨時喚出主視窗。
            </div>
          </div>
          <input
            type="checkbox"
            style={{ width: 20, height: 20, cursor: 'pointer', accentColor: '#10b981', marginLeft: 16 }}
            checked={form.auto_open_gui}
            onChange={(e) => onPreferenceChange('auto_open_gui', e.target.checked)}
          />
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 18px',
            backgroundColor: 'var(--bg-primary)',
            borderRadius: 'var(--radius-sm)',
            border: '1px solid var(--border-color)',
          }}
        >
          <div>
            <div style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--text-primary)' }}>
              啟動後自動開啟推論伺服器 (Auto-start Server on Startup)
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
              應用程式啟動完成後，立即自動加載指定模型並在背景運行 Gufo 推理引擎 (預設 Port {form.port})。
            </div>
          </div>
          <input
            type="checkbox"
            style={{ width: 20, height: 20, cursor: 'pointer', accentColor: '#10b981', marginLeft: 16 }}
            checked={form.auto_start_server}
            onChange={(e) => onPreferenceChange('auto_start_server', e.target.checked)}
          />
        </div>
      </div>
    </div>

    <div className="config-card">
      <div className="card-title">
        <Laptop size={18} color="#38bdf8" />
        <span>視窗位置與便攜環境 (Window &amp; Environment)</span>
      </div>
      <div className="card-subtitle">
        Gufo Studio 已啟用視窗狀態智慧記憶與免安裝便攜架構。
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 13, color: 'var(--text-secondary)' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <CheckCircle2 size={16} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>多螢幕智慧還原</strong>：系統會自動記住上次關閉或隱藏至系統匣時的視窗座標與大小；若偵測到外接螢幕拔除或座標超出顯示範圍，會自動安全回退至第一個螢幕（主螢幕）中央。
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}>
          <CheckCircle2 size={16} color="#10b981" style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>綠色便攜設計</strong>：所有配置檔案（<code>gufo-studio.config.json</code> 與 <code>gufo-studio.window.json</code>）皆存放於執行檔同層工作目錄（若安裝目錄唯讀則自動改存使用者資料目錄），複製資料夾即可隨身攜帶使用。
          </div>
        </div>
      </div>
    </div>
  </>
);
