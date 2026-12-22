import React, { useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Code2, FolderSearch, Layers, Loader2, Plus, Trash2 } from 'lucide-react';
import { ScannedLoraFile } from '../../types';
import {
  ImageLoraRow,
  parseImageLoraRows,
  sanitizeLoraAlias,
  serializeImageLoraRows,
} from '../../utils/imageModels';
import { useToast } from '../ToastProvider';

interface ImageLoraManagerProps {
  loras: string;
  loraDefaults: string;
  disabled: boolean;
  onChange: (next: { loras: string; lora_defaults: string }) => void;
}

export const ImageLoraManager: React.FC<ImageLoraManagerProps> = ({
  loras,
  loraDefaults,
  disabled,
  onChange,
}) => {
  const toast = useToast();
  const [rawMode, setRawMode] = useState(false);
  const [scanning, setScanning] = useState(false);

  const rows = useMemo(() => parseImageLoraRows(loras, loraDefaults), [loras, loraDefaults]);

  const emitRows = (nextRows: ImageLoraRow[]) => {
    onChange(serializeImageLoraRows(nextRows));
  };

  const ensureUniqueAlias = (base: string, existing: ImageLoraRow[]): string => {
    const clean = sanitizeLoraAlias(base);
    const taken = new Set(existing.map((r) => r.name.trim().toLowerCase()));
    if (!taken.has(clean.toLowerCase())) return clean;
    let idx = 2;
    while (taken.has(`${clean}_${idx}`.toLowerCase())) {
      idx++;
    }
    return `${clean}_${idx}`;
  };

  const handleAddFile = async () => {
    if (disabled) return;
    try {
      const selected = await invoke<string | null>('select_file', {
        title: '選擇 LoRA .safetensors 適配器檔案',
        filterName: 'Safetensors LoRA',
        extensions: ['safetensors'],
        defaultPath: undefined,
      });
      if (!selected) return;
      const alreadyExists = rows.some((r) => r.path.toLowerCase() === selected.toLowerCase());
      if (alreadyExists) {
        toast.info('此 LoRA 檔案已在清單中。');
        return;
      }
      const fileName = selected.split(/[\\/]/).pop() || selected;
      const alias = ensureUniqueAlias(fileName, rows);
      emitRows([
        ...rows,
        {
          name: alias,
          path: selected,
          enabledByDefault: false,
          defaultScale: 0.8,
        },
      ]);
      toast.success(`已加入 LoRA「${alias}」`);
    } catch (err) {
      toast.error(`選擇 LoRA 檔案失敗：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleScanLoraFolder = async () => {
    if (disabled || scanning) return;
    try {
      const selected = await invoke<string | null>('select_folder', {
        title: '選擇 LoRA .safetensors 所在資料夾',
        defaultPath: undefined,
      });
      if (!selected) return;
      setScanning(true);
      const found = await invoke<ScannedLoraFile[]>('scan_local_lora_files', {
        dir: selected,
      });
      if (found.length === 0) {
        toast.info('此資料夾內未找到 .safetensors LoRA 檔案。');
        return;
      }
      const existingPaths = new Set(rows.map((r) => r.path.toLowerCase()));
      const nextRows = [...rows];
      let addedCount = 0;
      for (const item of found) {
        if (existingPaths.has(item.path.toLowerCase())) continue;
        const alias = ensureUniqueAlias(item.alias || item.file_name, nextRows);
        nextRows.push({
          name: alias,
          path: item.path,
          enabledByDefault: false,
          defaultScale: 0.8,
        });
        existingPaths.add(item.path.toLowerCase());
        addedCount++;
      }
      if (addedCount > 0) {
        emitRows(nextRows);
        toast.success(`已批次匯入 ${addedCount} 個 LoRA（共掃描到 ${found.length} 個檔案）。`);
      } else {
        toast.info(`掃描到 ${found.length} 個 LoRA，但皆已在清單中。`);
      }
    } catch (err) {
      toast.error(`掃描 LoRA 資料夾失敗：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setScanning(false);
    }
  };

  const updateRow = (idx: number, patch: Partial<ImageLoraRow>) => {
    const nextRows = rows.map((row, i) => (i === idx ? { ...row, ...patch } : row));
    emitRows(nextRows);
  };

  const removeRow = (idx: number) => {
    emitRows(rows.filter((_, i) => i !== idx));
  };

  return (
    <div className="form-group">
      <div className="form-label" style={{ flexWrap: 'wrap', gap: 8 }}>
        <span style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          <Layers size={13} color="var(--text-sky)" />
          <span>LoRA 適配器管理 (--lora / --lora-default，共 {rows.length} 筆)</span>
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {!rawMode && (
            <>
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={disabled}
                onClick={() => void handleAddFile()}
              >
                <Plus size={11} />
                新增 .safetensors
              </button>
              <button
                type="button"
                className="btn-secondary-sm"
                disabled={disabled || scanning}
                onClick={() => void handleScanLoraFolder()}
              >
                {scanning ? <Loader2 size={11} className="spin" /> : <FolderSearch size={11} />}
                掃描資料夾
              </button>
            </>
          )}
          <button
            type="button"
            className={`btn-secondary-sm ${rawMode ? 'active' : ''}`}
            onClick={() => setRawMode((prev) => !prev)}
            title="切換視覺化表格 / 原始文字編輯模式"
          >
            <Code2 size={11} />
            {rawMode ? '視覺化管理' : '原始文字'}
          </button>
        </div>
      </div>

      {rawMode ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <textarea
            className="form-input"
            rows={3}
            style={{ fontFamily: 'var(--font-mono)', fontSize: 12, resize: 'vertical' }}
            placeholder="voxel=D:\Models\LoRAs\Qwen-Image-2.1-Voxel-Style.safetensors"
            value={loras}
            disabled={disabled}
            onChange={(e) => onChange({ loras: e.target.value, lora_defaults: loraDefaults })}
          />
          <input
            type="text"
            className="form-input"
            style={{ fontFamily: 'var(--font-mono)', fontSize: 12.5 }}
            placeholder="預設套用 (--lora-default NAME:SCALE)，例如：voxel:0.8"
            value={loraDefaults}
            disabled={disabled}
            onChange={(e) => onChange({ loras, lora_defaults: e.target.value })}
          />
        </div>
      ) : rows.length === 0 ? (
        <div className="image-lora-empty">
          尚未註冊任何 LoRA `.safetensors`。點擊上方「新增 .safetensors」或「掃描資料夾」即可批次管理（啟動後也可在生圖工作台即時開關與調整權重）。
        </div>
      ) : (
        <div className="image-lora-table">
          {rows.map((row, idx) => (
            <div key={`${row.path}-${idx}`} className="image-lora-row">
              <input
                type="text"
                className="form-input image-lora-alias"
                value={row.name}
                disabled={disabled}
                aria-label="LoRA Alias"
                title="請求時用於識別此 LoRA 的別名（不可含空白或 = : , ;）"
                onChange={(e) => updateRow(idx, { name: e.target.value })}
                onBlur={(e) => updateRow(idx, { name: sanitizeLoraAlias(e.target.value) })}
              />
              <span className="image-lora-path" title={row.path}>
                {row.path}
              </span>
              <label
                className="image-lora-default-toggle"
                title="未指定 loras 的請求是否預設套用此 LoRA (--lora-default)"
              >
                <input
                  type="checkbox"
                  checked={row.enabledByDefault}
                  disabled={disabled}
                  onChange={(e) => updateRow(idx, { enabledByDefault: e.target.checked })}
                />
                <span>預設</span>
              </label>
              {row.enabledByDefault && (
                <input
                  type="number"
                  className="form-input image-lora-scale"
                  min={0.05}
                  max={2}
                  step={0.05}
                  value={row.defaultScale}
                  disabled={disabled}
                  aria-label="LoRA 預設權重"
                  title="預設 LoRA 權重倍率 (0.05 - 2.0)"
                  onChange={(e) =>
                    updateRow(idx, {
                      defaultScale: Math.min(2, Math.max(0.05, parseFloat(e.target.value || '0.8'))),
                    })
                  }
                />
              )}
              <button
                type="button"
                className="btn-secondary-sm"
                style={{ color: 'var(--text-rose)' }}
                disabled={disabled}
                title={`移除 ${row.name}`}
                onClick={() => removeRow(idx)}
              >
                <Trash2 size={12} />
              </button>
            </div>
          ))}
        </div>
      )}
      {rows.length > 0 && !rawMode && (
        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
          提示：勾選「預設」的 LoRA 會附加 <code>--lora-default NAME:SCALE</code>；未勾選的仍會註冊（<code>--lora</code>）供生圖工作台動態啟用。
        </div>
      )}
    </div>
  );
};
