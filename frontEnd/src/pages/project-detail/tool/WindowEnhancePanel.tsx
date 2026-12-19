import React, { useState, useRef, useEffect } from 'react';
import { Button, Checkbox, InputNumber, Slider, Tooltip } from 'antd';
import {
  AimOutlined,
  CloseOutlined,
  MenuFoldOutlined,
  ReloadOutlined,
  SlidersOutlined,
} from '@ant-design/icons';
import type { MusicaParams } from '@/utils/weldEnhance';

interface NumericParamDef {
  key: Exclude<keyof MusicaParams, 'excludeBg' | 'fixDetectorBorder'>;
  label: string;
  min: number;
  max: number;
  step: number;
  precision: number;
  tooltip?: string;
}

const PARAM_DEFS: NumericParamDef[] = [
  { key: 'fineGain', label: '微细裂纹增益', min: 0.5, max: 5.0, step: 0.05, precision: 2 },
  { key: 'mediumGain', label: '中尺度缺陷增益', min: 0.5, max: 6.0, step: 0.05, precision: 2 },
  { key: 'broadRatio', label: '宽尺度增益比例', min: 0.2, max: 1.5, step: 0.02, precision: 2, tooltip: '宽尺度缺陷相对于中尺度的增益比例' },
  { key: 'coarseKeep', label: '大尺度动态压缩', min: 0.05, max: 1.0, step: 0.02, precision: 2 },
  { key: 'noiseCoring', label: '噪声门控系数', min: 0.0, max: 4.0, step: 0.1, precision: 2, tooltip: '抑制细小胶片颗粒噪声并自适应高噪预平滑' },
  { key: 'nonlinearP', label: '弱对比非线性幂指数', min: 0.4, max: 1.1, step: 0.02, precision: 2, tooltip: '<1 可重点拉大微弱气孔/夹渣/未熔合' },
  { key: 'destripe', label: '扫描条纹抑制', min: 0.0, max: 1.2, step: 0.05, precision: 2, tooltip: '抑制胶片扫描仪水平细亮线与纵向暗电流条带' },
  { key: 'centerFocus', label: '焊缝中心权重', min: 0.0, max: 1.0, step: 0.02, precision: 2, tooltip: '抑制椭圆管焊缝框两侧极亮管壁边与四角空气对窗宽的劫持' },
  { key: 'weldFocus', label: '焊缝高频聚焦度', min: 0.0, max: 1.0, step: 0.05, precision: 2, tooltip: '压低框外母材噪点与铅字黑环，无缝过渡' },
  { key: 'lowPct', label: '下分位数 (%)', min: 0.0, max: 20.0, step: 0.5, precision: 2 },
  { key: 'highPct', label: '上分位数 (%)', min: 80.0, max: 100.0, step: 0.5, precision: 2 },
];

export interface WindowEnhancePanelProps {
  params: MusicaParams;
  isEnhanced: boolean;
  isEnhancing: boolean;
  disabled?: boolean;
  onChangeParams: (patch: Partial<MusicaParams>) => void;
  onAutoDetect: () => void;
  onReset: () => void;
  onClose: () => void;
}

const WindowEnhancePanel: React.FC<WindowEnhancePanelProps> = ({
  params,
  isEnhanced,
  isEnhancing,
  disabled = false,
  onChangeParams,
  onAutoDetect,
  onReset,
  onClose,
}) => {
  const [collapsed, setCollapsed] = useState(true);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = e.clientX - dragRef.current.startX;
      const dy = e.clientY - dragRef.current.startY;
      setOffset({
        x: dragRef.current.origX + dx,
        y: dragRef.current.origY + dy,
      });
    };
    const onUp = () => {
      dragRef.current = null;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, []);

  const handleHeaderMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    e.preventDefault();
    e.stopPropagation();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: offset.x,
      origY: offset.y,
    };
  };

  const stopBubble = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  const statusText = isEnhancing
    ? '精算中…'
    : isEnhanced
      ? '已生效'
      : '拖选焊缝生效';

  const statusColor = isEnhancing
    ? '#faad14'
    : isEnhanced
      ? '#52c41a'
      : '#94a3b8';

  if (collapsed) {
    return (
      <div
        className="window-enhance-panel"
        onMouseDown={(e) => {
          stopBubble(e);
          handleHeaderMouseDown(e);
        }}
        onWheel={stopBubble}
        onDoubleClick={stopBubble}
        style={{
          transform: `translate(${offset.x}px, ${offset.y}px)`,
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          background: '#363636ff',
          padding: '12px 8px',
          borderRadius: 8,
          boxShadow: '0 4px 12px rgba(248, 247, 247, 0.5)',
          border: '1px solid #faf8f8ff',
          width: 58,
          alignItems: 'center',
          pointerEvents: 'auto',
          cursor: 'move',
          userSelect: 'none',
        }}
      >
        <Tooltip title={isEnhancing ? '展开算法参数调优（精算中…）' : isEnhanced ? '展开算法参数调优（已生效）' : '展开算法参数调优'} placement="right">
          <Button
            type="text"
            shape="circle"
            disabled={disabled}
            icon={<SlidersOutlined style={{ fontSize: 18 }} />}
            onClick={() => setCollapsed(false)}
            style={{
              width: 40,
              height: 40,
              color: '#fff',
              background: isEnhancing ? '#d48806' : isEnhanced ? '#1890ff' : 'transparent',
              border: isEnhanced || isEnhancing ? 'none' : '1px solid #434343',
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              position: 'relative',
            }}
          />
        </Tooltip>

        <Tooltip title="自动定位焊缝并增强" placement="right">
          <Button
            type="text"
            shape="circle"
            disabled={disabled}
            icon={<AimOutlined style={{ fontSize: 17 }} />}
            onClick={onAutoDetect}
            style={{
              width: 40,
              height: 40,
              color: 'rgba(255, 255, 255, 0.85)',
              background: 'transparent',
              border: '1px solid #434343',
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
            }}
          />
        </Tooltip>

        <div style={{ width: '80%', height: 1, background: '#434343', margin: '4px 0' }} />

        <Tooltip title="退出窗位窗宽模式" placement="right">
          <Button
            danger
            type="text"
            shape="circle"
            icon={<CloseOutlined />}
            style={{ width: 40, height: 40, color: '#ff4d4f', border: '1px solid #5c2b2b' }}
            onClick={onClose}
          />
        </Tooltip>
      </div>
    );
  }

  return (
    <div
      className="window-enhance-panel"
      onMouseDown={stopBubble}
      onWheel={stopBubble}
      onDoubleClick={stopBubble}
      style={{
        transform: `translate(${offset.x}px, ${offset.y}px)`,
        width: 280,
        maxHeight: '100%',
        display: 'flex',
        flexDirection: 'column',
        background: 'rgba(28, 30, 34, 0.96)',
        border: '1px solid #3a404c',
        borderRadius: 8,
        boxShadow: '0 6px 20px rgba(0, 0, 0, 0.55)',
        color: '#e4e8ef',
        pointerEvents: 'auto',
        overflow: 'hidden',
        userSelect: 'none',
      }}
    >
      <style>{`
        .window-enhance-panel .we-scroll::-webkit-scrollbar {
          width: 6px;
        }
        .window-enhance-panel .we-scroll::-webkit-scrollbar-track {
          background: transparent;
        }
        .window-enhance-panel .we-scroll::-webkit-scrollbar-thumb {
          background: #464e5c;
          border-radius: 3px;
        }
        .window-enhance-panel .we-input.ant-input-number {
          background: #252a33;
          border-color: #444c59;
          width: 72px;
        }
        .window-enhance-panel .we-input .ant-input-number-input {
          color: #e6ebf2;
          font-size: 12px;
          height: 22px;
          padding: 0 6px;
        }
        .window-enhance-panel .we-input .ant-input-number-handler-wrap {
          background: #2c323d;
          border-left-color: #444c59;
        }
        .window-enhance-panel .we-input .ant-input-number-handler {
          border-color: #444c59;
          color: #9aa4b2;
        }
        .window-enhance-panel .ant-slider {
          margin: 4px 2px 2px;
        }
        .window-enhance-panel .ant-slider-rail {
          background-color: #3a404c;
          height: 4px;
        }
        .window-enhance-panel .ant-slider-track {
          background-color: #4ca3ff;
          height: 4px;
        }
        .window-enhance-panel .ant-slider-handle::after {
          background-color: #4ca3ff;
          box-shadow: 0 0 0 2px #4ca3ff;
          width: 10px;
          height: 10px;
          inset-block-start: 0;
          inset-inline-start: 0;
        }
        .window-enhance-panel .ant-checkbox-wrapper {
          color: #dce2ea;
          font-size: 12px;
        }
      `}</style>

      {/* 可拖拽标题栏 */}
      <div
        onMouseDown={handleHeaderMouseDown}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '8px 10px 8px 12px',
          background: 'rgba(36, 40, 48, 0.98)',
          borderBottom: collapsed ? 'none' : '1px solid #353b46',
          cursor: 'move',
          flexShrink: 0,
          gap: 6,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span
            style={{
              color: '#8cc4ff',
              fontSize: 12,
              fontWeight: 600,
              whiteSpace: 'nowrap',
            }}
          >
            算法参数调优
          </span>
          <span
            style={{
              fontSize: 10,
              color: statusColor,
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
            }}
          >
            {statusText}
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0 }}>
          <Tooltip title="自动定位焊缝并增强" placement="bottom">
            <Button
              type="text"
              size="small"
              disabled={disabled}
              icon={<AimOutlined style={{ fontSize: 12 }} />}
              onClick={onAutoDetect}
              style={{ color: '#9ed0ff', width: 24, height: 24, padding: 0 }}
            />
          </Tooltip>
          <Tooltip title="重置默认参数" placement="bottom">
            <Button
              type="text"
              size="small"
              disabled={disabled}
              icon={<ReloadOutlined style={{ fontSize: 12 }} />}
              onClick={onReset}
              style={{ color: '#cbd5e1', width: 24, height: 24, padding: 0 }}
            />
          </Tooltip>
          <Tooltip title="收起参数面板" placement="bottom">
            <Button
              type="text"
              size="small"
              icon={<MenuFoldOutlined style={{ fontSize: 12 }} />}
              onClick={() => setCollapsed(true)}
              style={{ color: '#cbd5e1', width: 24, height: 24, padding: 0 }}
            />
          </Tooltip>
          <Tooltip title="退出窗位窗宽模式" placement="bottom">
            <Button
              danger
              type="text"
              size="small"
              icon={<CloseOutlined style={{ fontSize: 11 }} />}
              onClick={onClose}
              style={{
                width: 24,
                height: 24,
                padding: 0,
                color: '#ff4d4f',
                border: '1px solid #5c2b2b',
                marginLeft: 2,
              }}
            />
          </Tooltip>
        </div>
      </div>

      {/* 参数调优列表 */}
      {!collapsed && (
        <div
          className="we-scroll"
          style={{
            padding: '10px 12px 12px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 10,
          }}
        >
          {PARAM_DEFS.map((def) => {
            const val = params[def.key];
            return (
              <div key={def.key} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                  }}
                >
                  <Tooltip title={def.tooltip} placement="left">
                    <span
                      style={{
                        fontSize: 12,
                        color: '#e2e8f0',
                        lineHeight: 1.3,
                        cursor: def.tooltip ? 'help' : 'default',
                      }}
                    >
                      {def.label}
                    </span>
                  </Tooltip>
                  <InputNumber
                    className="we-input"
                    size="small"
                    disabled={disabled}
                    min={def.min}
                    max={def.max}
                    step={def.step}
                    precision={def.precision}
                    value={val}
                    onChange={(next) => {
                      if (typeof next === 'number' && Number.isFinite(next)) {
                        const clamped = Math.max(def.min, Math.min(def.max, next));
                        onChangeParams({ [def.key]: clamped } as Partial<MusicaParams>);
                      }
                    }}
                  />
                </div>
                <Slider
                  disabled={disabled}
                  min={def.min}
                  max={def.max}
                  step={def.step}
                  value={val}
                  tooltip={{ open: false }}
                  onChange={(next) => {
                    if (typeof next === 'number' && Number.isFinite(next)) {
                      onChangeParams({ [def.key]: next } as Partial<MusicaParams>);
                    }
                  }}
                />
              </div>
            );
          })}

          <div
            style={{
              height: 1,
              background: '#353b46',
              margin: '2px 0',
            }}
          />

          <Checkbox
            disabled={disabled}
            checked={params.excludeBg}
            onChange={(e) => onChangeParams({ excludeBg: e.target.checked })}
          >
            自动剔除黑背景
          </Checkbox>
        </div>
      )}
    </div>
  );
};

export default WindowEnhancePanel;
