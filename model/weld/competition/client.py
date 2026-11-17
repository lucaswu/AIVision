"""远洋 AI 人机大赛评分系统接口客户端与提交 Payload 构建器。

接口说明文档：http://www.farain.com:3030/doc/AI人机大赛评分系统接口说明.html
提交地址：POST http://www.farain.com:3030/testing/ai/ray/submit
请求头：Content-Type: application/json
"""

from __future__ import annotations

import json
import logging
import re
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple, Union

from . import standards as std
from .evaluator import PIXEL_SIZE_MM, DefectRecord, ImageEvaluation
from .process_infer import CraftAttributes, infer_craft_attributes
from .standards import WeldSpec, parse_spec

DEFAULT_SUBMIT_URL = "http://www.farain.com:3030/testing/ai/ray/submit"

logger = logging.getLogger(__name__)

# 服务端缺陷枚举 (EDefect)
DEFECT_TYPE_TO_IDX: Dict[str, int] = {
    "裂纹": 1,
    "未熔合": 2,
    "未焊透": 3,
    "条形缺陷": 4,
    "圆形缺陷": 5,
    "咬边": 6,
    "根部咬边": 6,
    "内凹": 7,
    "根部内凹": 7,
    "伪缺陷": 8,
    "综合评级": 9,
    "烧穿": 10,
    "错边": 11,
    "偏析": 12,
    "衍射": 13,
    "未填满": 14,
}

DEFECT_IDX_TO_NAME: Dict[int, str] = {
    1: "裂纹",
    2: "未熔合",
    3: "未焊透",
    4: "条形缺陷",
    5: "圆形缺陷",
    6: "咬边",
    7: "内凹",
    8: "伪缺陷",
    9: "综合评级",
    10: "烧穿",
    11: "错边",
    12: "偏析",
    13: "衍射",
    14: "未填满",
    0: " ",
}

TYPE_SEVERITY_WEIGHTS: Dict[str, int] = {
    "裂纹": 100,
    "未熔合": 90,
    "未焊透": 85,
    "综合评级": 75,  # 规则第 6 条：评定区内同时存在圆形与条形缺陷需综合评级时，务必选“综合评级”，单选不得分
    "条形缺陷": 70,
    "根部内凹": 60,
    "根部咬边": 55,
    "咬边": 50,
    "内凹": 50,
    "圆形缺陷": 30,
}


# ---------------------------------------------------------------------------
# 竞赛缺陷智能校准与主缺陷提纯策略
# ---------------------------------------------------------------------------

def _extract_axial_transverse_mm(
    rec: Mapping[str, Any], px: float
) -> Optional[Tuple[Tuple[float, float], Tuple[float, float]]]:
    """根据原图 bbox 与轴向起点 x_mm 解析 (沿焊缝区间_mm, 垂直焊缝区间_mm)。"""
    bbox = rec.get("bbox_original")
    if not isinstance(bbox, (list, tuple)) or len(bbox) != 4 or px <= 0:
        return None
    b = [float(v) for v in bbox]
    x_mm = float(rec.get("x_mm") or 0.0)
    x_px_est = x_mm / px
    d0 = abs(x_px_est - b[0])
    d1 = abs(x_px_est - b[1])
    if abs(d1 - d0) <= 2.0:
        is_vert = (b[3] - b[1]) > (b[2] - b[0])
    else:
        is_vert = d1 < d0
    if is_vert:
        return (b[1] * px, b[3] * px), (b[0] * px, b[2] * px)
    return (b[0] * px, b[2] * px), (b[1] * px, b[3] * px)


def _refresh_calibrated_grades(records: List[Dict[str, Any]], wspec: Optional[WeldSpec]) -> None:
    """在校准改判类型或合并长度后，按 NB/T 47013.2 与 2026 竞赛规则刷新单条记录的评定等级。"""
    t = wspec.thickness if wspec else 0.0
    is_pipe = wspec.is_pipe if wspec else False
    root_types = ("根部内凹", "根部咬边", "内凹", "咬边")
    total_root_len = sum(float(r.get("length_mm") or 0.0) for r in records if r.get("defect_type") in root_types)
    limit_iii = std.pipe_root_length_limit_mm(wspec) if (wspec and is_pipe) else None

    for r in records:
        dt = str(r.get("defect_type", "")).strip()
        if dt in ("裂纹", "未熔合", "未焊透"):
            r["grade"] = 4
            r["grade_label"] = std.grade_label(4)
        elif dt == "条形缺陷" and t > 0:
            length = float(r.get("length_mm") or 0.0)
            g = std.strip_grade([(0.0, max(length, 0.0))], t)
            r["grade"] = g
            r["grade_label"] = std.grade_label(g)
        elif dt == "圆形缺陷" and t > 0:
            pts = r.get("points")
            if pts is None:
                raw_len = float(r.get("length_mm") or 0.0)
                eff_scale = 0.48 if (0 < t <= 10.0) else 0.42
                d_mm = raw_len * eff_scale
                calc_pts = max(1, std.round_points(d_mm, t))
                g = std.round_grade(calc_pts, d_mm, t)
                r["points"] = calc_pts
                r["quantity"] = str(calc_pts)
                r["grade"] = g
                r["grade_label"] = std.grade_label(g)
        elif dt in root_types and is_pipe:
            g = std.pipe_root_grade(total_root_len, limit_iii)
            r["grade"] = g
            r["grade_label"] = std.grade_label(g)


def recompute_overall_grade(records: Sequence[Mapping[str, Any]]) -> int:
    """由有效缺陷记录列表汇总整幅影像的最终质量等级（无有效缺陷时为 1 级）。"""
    valid_grades = [int(r["grade"]) for r in records if r.get("grade") in (1, 2, 3, 4)]
    return max(valid_grades) if valid_grades else 1


def calibrate_defect_records(records: Sequence[Union[DefectRecord, Mapping[str, Any]]],
                             spec: Optional[Union[WeldSpec, str, int, float]] = None,
                             pixel_size_mm: float = PIXEL_SIZE_MM) -> List[Dict[str, Any]]:
    """针对竞赛射线底片定性易混点，结合焊接规范与缺陷形态学进行物理与国标校准：
    1. 宽钝伪裂纹校准：长宽比 < 3.0 且短轴估算 > 2.2mm 的暗纹非真实裂纹，按长宽比校准为条形或圆形缺陷；
    2. 管道低长宽比短缺陷：管道环缝中长度 < 12mm 且长宽比 < 4.5 的钝头线性缺陷校准为条形缺陷（条渣）；
    3. 厚板坡口多道焊：板厚 t >= 15mm 且模型对未焊透置信度不高（< 0.60）时，校准为坡口未熔合，高置信度根部未焊透予以保留；
    4. 单面焊管道根部内凹优选：单面焊管道中根部内凹为关键特征缺陷，抑制重叠的大框未熔合虚警；
    5. 同类共线断续缺陷合并：校验垂直焊缝方向共线，并用真实 2D 包络框轴向跨度计算合并长度，不将真实裂纹/未焊透降级篡改为条渣。
    """
    wspec: Optional[WeldSpec] = None
    if spec is not None:
        try:
            wspec = spec if isinstance(spec, WeldSpec) else parse_spec(spec)
        except Exception:
            wspec = None

    t = wspec.thickness if wspec else 0.0
    is_pipe = wspec.is_pipe if wspec else False
    band_mm = std.strip_band_width_mm(t) if t > 0 else 4.0
    px = pixel_size_mm if pixel_size_mm and pixel_size_mm > 0 else PIXEL_SIZE_MM

    rec_dicts = [dict(rec if isinstance(rec, Mapping) else rec.__dict__) for rec in records]
    has_root_concave = any(r.get("defect_type") in ("根部内凹", "内凹") for r in rec_dicts)

    calibrated: List[Dict[str, Any]] = []
    for r in rec_dicts:
        dtype = str(r.get("defect_type", "")).strip()
        ar_raw = r.get("aspect_ratio")
        try:
            ar = float(ar_raw) if ar_raw is not None else 1.0
        except (ValueError, TypeError):
            ar = 1.0
        l_raw = r.get("length_mm")
        try:
            length = float(l_raw) if l_raw is not None else 0.0
        except (ValueError, TypeError):
            length = 0.0
        conf_raw = r.get("confidence")
        conf = float(conf_raw) if isinstance(conf_raw, (int, float)) else None
        minor_mm = length / max(ar, 1.0)

        # 规则 1：宽钝型伪裂纹（长宽比 < 3.0 且 短轴 > 2.2mm）非真实裂纹，按长宽比校准为条形或圆形缺陷
        if dtype == "裂纹" and ar < 3.0 and minor_mm > 2.2:
            r["defect_type"] = "条形缺陷" if (ar >= 2.0 or (is_pipe and length >= 5.0)) else "圆形缺陷"

        # 规则 2：管道短小未焊透（长宽比 < 4.5 且 长度 < 12mm）多为条渣（条形缺陷）
        elif dtype == "未焊透" and is_pipe and length < 12.0 and ar < 4.5:
            r["defect_type"] = "条形缺陷"

        # 规则 3：厚板（t >= 15mm）坡口熔化焊中，低/中等置信度未焊透校准为坡口未熔合；高置信度（>=0.60）根部未焊透保留原判
        elif dtype == "未焊透" and not is_pipe and t >= 15.0 and (conf is None or conf < 0.60):
            r["defect_type"] = "未熔合"

        # 规则 4：单面焊管道中，若检出根部内凹，则剔除重叠包络的未熔合假阳性
        elif dtype == "未熔合" and is_pipe and has_root_concave:
            continue

        calibrated.append(r)

    # 规则 5：同类共线线性缺陷合并（校验垂直焊缝方向共线，使用真实轴向包络跨度，不跨类篡改真实裂纹）
    linears = [r for r in calibrated if r.get("defect_type") in ("裂纹", "未熔合", "未焊透", "条形缺陷")]
    merged_linears: List[Dict[str, Any]] = []
    linears.sort(key=lambda item: float(item.get("x_mm") or 0.0))
    for r in linears:
        curr_dt = str(r.get("defect_type", "")).strip()
        merged_into_prev = False
        for last in reversed(merged_linears):
            last_dt = str(last.get("defect_type", "")).strip()
            if last_dt != curr_dt:
                continue
            if last.get("roi_index", 0) != r.get("roi_index", 0):
                continue
            last_x = float(last.get("x_mm") or 0.0)
            last_l = float(last.get("length_mm") or 0.0)
            curr_x = float(r.get("x_mm") or 0.0)
            curr_l = float(r.get("length_mm") or 0.0)
            max_gap = max(4.0, min(last_l, curr_l)) if curr_dt == "条形缺陷" else 2.0

            sp_last = _extract_axial_transverse_mm(last, px)
            sp_curr = _extract_axial_transverse_mm(r, px)
            if sp_last is not None and sp_curr is not None:
                a_last, c_last = sp_last
                a_curr, c_curr = sp_curr
                trans_gap = max(c_curr[0], c_last[0]) - min(c_curr[1], c_last[1])
                if trans_gap > band_mm:
                    continue
                gap = max(a_curr[0], a_last[0]) - min(a_curr[1], a_last[1])
                if gap <= max_gap:
                    new_a0 = min(a_last[0], a_curr[0])
                    new_a1 = max(a_last[1], a_curr[1])
                    new_l = round(max(new_a1 - new_a0, last_l, curr_l), 2)
                    b1, b2 = last["bbox_original"], r["bbox_original"]
                    last["bbox_original"] = [
                        round(min(float(b1[0]), float(b2[0])), 1),
                        round(min(float(b1[1]), float(b2[1])), 1),
                        round(max(float(b1[2]), float(b2[2])), 1),
                        round(max(float(b1[3]), float(b2[3])), 1),
                    ]
                    last["x_mm"] = round(min(last_x, curr_x), 2)
                    last["length_mm"] = new_l
                    last["quantity"] = f"{new_l:.2f}" if abs(round(new_l, 1) - new_l) > 1e-4 else f"{new_l:.1f}"
                    merged_into_prev = True
                    break
            else:
                gap = curr_x - (last_x + last_l)
                if 0 <= gap <= max_gap:
                    new_l = round((curr_x + curr_l) - last_x, 2)
                    last["length_mm"] = new_l
                    last["quantity"] = str(new_l)
                    merged_into_prev = True
                    break
        if not merged_into_prev:
            merged_linears.append(r)

    others = [r for r in calibrated if r.get("defect_type") not in ("裂纹", "未熔合", "未焊透", "条形缺陷")]
    final_records = merged_linears + others
    _refresh_calibrated_grades(final_records, wspec)
    return final_records


def select_primary_defects(records: Sequence[Union[DefectRecord, Mapping[str, Any]]],
                           grade: int = -1,
                           max_count: int = 1) -> List[Dict[str, Any]]:
    """竞赛模式下筛选决定评级的主计分缺陷（避免多报虚警扣分）。
    
    规则：
    1. 优先筛选自身 grade 与整幅图评定等级相符的缺陷（如整幅图为 IV 级，则优先选致死缺陷）；
    2. 严重度与类别优先级：平面致死缺陷（裂纹/未熔合/未焊透） > 综合评级 > 条形缺陷 > 根部缺陷 > 圆形缺陷；
    3. 几何尺度：长缺陷按长度优先，气孔群按点数优先；
    4. 空间去重：重叠检测仅保留最显著项。
    """
    if not records:
        return []

    rec_dicts = [dict(r if isinstance(r, Mapping) else r.__dict__) for r in records]
    candidates = [r for r in rec_dicts if r.get("grade") == grade] or rec_dicts

    def score_record(r: Mapping[str, Any]) -> Tuple[int, int, float, float]:
        dt = str(r.get("defect_type", "")).strip()
        tw = TYPE_SEVERITY_WEIGHTS.get(dt, 0)
        l_val = r.get("length_mm")
        try:
            length = float(l_val) if l_val is not None else 0.0
        except (ValueError, TypeError):
            length = 0.0
        p_val = r.get("points")
        try:
            pts = float(p_val) if p_val is not None else 0.0
        except (ValueError, TypeError):
            pts = 0.0

        is_fatal = 1 if dt in ("裂纹", "未熔合", "未焊透") else 0
        if is_fatal:
            # 致命平面缺陷以最大几何尺度（长度）为主：全贯穿大缺陷（如 75.88mm）优先于局部小缺陷（如 6.88mm）
            return (is_fatal, 1, length, 0.0)
        if dt == "圆形缺陷":
            return (is_fatal, tw, pts, length)
        return (is_fatal, tw, length, pts)

    sorted_candidates = sorted(candidates, key=score_record, reverse=True)
    return sorted_candidates[:max_count]


# ---------------------------------------------------------------------------
# 单题与缺陷项构建
# ---------------------------------------------------------------------------

def format_x_coordinate(x_mm: Union[float, int, str]) -> str:
    """X 坐标写成数字字符串，保留两位小数，例如 '12.50'。"""
    try:
        val = float(x_mm)
        return f"{val:.2f}"
    except (ValueError, TypeError):
        return str(x_mm)


def format_defect_parameter(idx: int, rec: Mapping[str, Any]) -> str:
    """按缺陷类型格式化 CanShu 字符串：
    - 圆形缺陷 (Idx 5)：点数字符串，例如 '3'
    - 综合评级 (Idx 9)：'条形长度,圆形点数'，例如 '12.50,3'（长度保留 2 位小数）
    - 伪缺陷/烧穿/错边/偏析/衍射/未填满：留空 ''
    - 其余缺陷 (1, 2, 3, 4, 6, 7)：长度字符串，保留 2 位小数，例如 '12.50'
    """
    if idx == 5:
        # 圆形缺陷：点数
        pts = rec.get("points")
        if pts is not None:
            return str(int(pts))
        qty = str(rec.get("quantity", "")).strip()
        return qty if qty.isdigit() else "0"

    if idx == 9:
        # 综合评级：条形缺陷长度,圆形缺陷点数
        strip_len = rec.get("length_mm")
        pts = rec.get("points")
        if strip_len is not None and pts is not None:
            return f"{float(strip_len):.2f},{int(pts)}"
        # 若未直接提供，尝试解析 quantity (如 "12.5, 3")
        qty = str(rec.get("quantity", "")).replace("，", ",")
        parts = [p.strip() for p in qty.split(",") if p.strip()]
        if len(parts) >= 2:
            try:
                l_val = float(parts[0])
                p_val = int(parts[1])
                return f"{l_val:.2f},{p_val}"
            except ValueError:
                return f"{parts[0]},{parts[1]}"
        return qty

    if idx in (8, 10, 11, 12, 13, 14):
        # 无需长度参数
        return ""

    # 线性/面状缺陷：长度
    length = rec.get("length_mm")
    if length is not None:
        return f"{float(length):.2f}"
    qty = str(rec.get("quantity", "")).strip()
    try:
        val = float(qty)
        return f"{val:.2f}"
    except ValueError:
        return qty


def build_defect_item(rec: Union[DefectRecord, Mapping[str, Any]]) -> Optional[Dict[str, Any]]:
    """将单条缺陷记录转换为服务端 ListDefect 项。"""
    r = rec if isinstance(rec, Mapping) else rec.__dict__
    dtype = str(r.get("defect_type", "")).strip()
    if not dtype or dtype in ("无", "无缺陷", "none", "null"):
        return None

    idx = DEFECT_TYPE_TO_IDX.get(dtype)
    if idx is None:
        logger.warning(f"未知缺陷定性已忽略: {dtype}")
        return None

    x_val = r.get("x_mm")
    if x_val is None:
        x_val = r.get("x_px", 0.0)
    x_str = format_x_coordinate(x_val)
    param_str = format_defect_parameter(idx, r)

    return {
        "Idx": idx,
        "XZuoBiao": x_str,
        "CanShu": param_str,
    }


def build_submit_item(ev: Union[ImageEvaluation, Mapping[str, Any]],
                      spec: Optional[Union[WeldSpec, str, int, float]] = None,
                      craft: Optional[CraftAttributes] = None,
                      primary_only: bool = False,
                      calibrate_defects: bool = False) -> Dict[str, Any]:
    """构建 submitList 中的单题对象。
    
    参数：
    - primary_only: 为 True 时仅保留决定评级的一处最关键主缺陷（竞赛推荐，避免多检扣分）；
    - calibrate_defects: 为 True 时针对粗钝伪裂纹、厚板多道焊未熔合/未焊透易混缺陷进行形态学校准。
    """
    d = ev if isinstance(ev, Mapping) else ev.to_dict()
    img_name = str(d.get("image_name", ""))
    # TiMuXuHao：题库真实序号，字符串，与图片文件名（去掉扩展名）一一对应
    timu_xuhao = Path(img_name).stem if img_name else str(d.get("image_path", ""))

    # PingJiIdx：取「评级 PingJi」的 value (1..4)，未选择填 -1
    raw_grade = d.get("grade", -1)
    pingji_idx = int(raw_grade) if raw_grade in (1, 2, 3, 4) else -1

    # 工艺属性推断
    spec_val = spec or d.get("spec", "")
    if craft is None:
        craft = infer_craft_attributes(spec_val) if spec_val else CraftAttributes()

    records = list(d.get("records") or [])
    px = float(d.get("pixel_size_mm") or PIXEL_SIZE_MM)
    if calibrate_defects and records:
        records = calibrate_defect_records(records, spec=spec_val, pixel_size_mm=px)
        if pingji_idx in (1, 2, 3, 4):
            pingji_idx = recompute_overall_grade(records)

    if primary_only and records:
        records = select_primary_defects(records, grade=pingji_idx, max_count=1)

    # ListDefect 构建：没有缺陷时传空数组 []
    defect_list: List[Dict[str, Any]] = []
    for rec in records:
        item = build_defect_item(rec)
        if item is not None:
            defect_list.append(item)

    return {
        "TiMuXuHao": timu_xuhao,
        "PingJiIdx": pingji_idx,
        "HanFengXingShiIdx": craft.weld_form_idx,
        "HanJieFangFaIdx": craft.welding_method_idx,
        "ShiHanWeiZhiIdx": craft.welding_position_idx,
        "Type": 0,
        "ListDefect": defect_list,
    }


# ---------------------------------------------------------------------------
# 全局 Payload 构建与校验
# ---------------------------------------------------------------------------

def build_submission_payload(name: str,
                             password: str,
                             changci: str,
                             items: Sequence[Dict[str, Any]]) -> Dict[str, Any]:
    """构建顶层 POST 请求体。"""
    return {
        "name": str(name).strip(),
        "password": str(password).strip(),
        "changci": str(changci).strip(),
        "type": 4,  # 固定填 4
        "submitList": list(items),
    }


def validate_submission_payload(payload: Mapping[str, Any]) -> List[str]:
    """对即将提交的 payload 执行全面合规自检，返回问题描述列表（为空表示完全合规）。"""
    issues: List[str] = []
    for f in ("name", "password", "changci"):
        if not str(payload.get(f, "")).strip():
            issues.append(f"顶层必填字段缺失或为空: '{f}'")

    if payload.get("type") != 4:
        issues.append(f"type 必须固定为 4，当前值为: {payload.get('type')}")

    submit_list = payload.get("submitList")
    if not isinstance(submit_list, list):
        issues.append("submitList 必须是 JSON 数组")
        return issues

    if len(submit_list) == 0:
        issues.append("submitList 题库数组为空")

    for idx, item in enumerate(submit_list):
        if not isinstance(item, dict):
            issues.append(f"第 {idx} 题数据不是 JSON 对象")
            continue
        xuhao = str(item.get("TiMuXuHao", "")).strip()
        if not xuhao:
            issues.append(f"第 {idx} 题缺失 TiMuXuHao")
        if item.get("Type") != 0:
            issues.append(f"第 {idx} 题 ({xuhao}) Type 必须固定为 0")
        if item.get("PingJiIdx") not in (1, 2, 3, 4, -1):
            issues.append(f"第 {idx} 题 ({xuhao}) PingJiIdx 值非法: {item.get('PingJiIdx')}")

        defects = item.get("ListDefect")
        if not isinstance(defects, list):
            issues.append(f"第 {idx} 题 ({xuhao}) ListDefect 必须为数组")
            continue

        for d_idx, defect in enumerate(defects):
            d_type_idx = defect.get("Idx")
            if d_type_idx not in DEFECT_IDX_TO_NAME:
                issues.append(f"第 {idx} 题 ({xuhao}) 第 {d_idx} 条缺陷 Idx 非法: {d_type_idx}")
            x_str = str(defect.get("XZuoBiao", ""))
            # 校验 X 坐标两位小数格式
            if d_type_idx not in (8, 10, 11, 12, 13, 14, 0, -1):
                if not re.fullmatch(r"-?\d+(\.\d{2})?", x_str):
                    issues.append(f"第 {idx} 题 ({xuhao}) 缺陷 X 坐标格式不合规（需保留两位小数）: {x_str!r}")
            # 综合评级参数校验
            if d_type_idx == 9:
                param = str(defect.get("CanShu", ""))
                if not re.fullmatch(r"\d+(\.\d{2})?,\d+", param):
                    issues.append(f"第 {idx} 题 ({xuhao}) 综合评级参数需为 '长度,点数' (如 12.50,3): {param!r}")

    return issues


def save_submission_json(payload: Mapping[str, Any], path: Union[str, Path]) -> Path:
    """将完整请求体保存为标准 JSON 文件，用于 U 盘应急离线拷贝。"""
    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    return out_path


# ---------------------------------------------------------------------------
# 在线网络提交
# ---------------------------------------------------------------------------

@dataclass
class SubmitResponse:
    success: bool
    code: int
    data: Dict[str, Any]
    error_msg: str
    raw_text: str


def submit_to_server(payload: Mapping[str, Any],
                     url: str = DEFAULT_SUBMIT_URL,
                     timeout: float = 20.0) -> SubmitResponse:
    """执行 HTTP POST 提交至评分系统接口。"""
    body_bytes = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url=url,
        data=body_bytes,
        headers={
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": "AIVision-Competition-Client/1.0",
        },
        method="POST",
    )

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_text = resp.read().decode("utf-8", errors="replace")
            status_code = resp.status
    except urllib.error.HTTPError as http_err:
        raw_text = http_err.read().decode("utf-8", errors="replace")
        return SubmitResponse(
            success=False,
            code=http_err.code,
            data={},
            error_msg=f"HTTP 错误 {http_err.code}: {raw_text}",
            raw_text=raw_text,
        )
    except urllib.error.URLError as net_err:
        return SubmitResponse(
            success=False,
            code=-1,
            data={},
            error_msg=f"网络连接失败: {net_err.reason}",
            raw_text="",
        )
    except Exception as exc:
        return SubmitResponse(
            success=False,
            code=-2,
            data={},
            error_msg=f"请求异常: {exc}",
            raw_text="",
        )

    try:
        res_json = json.loads(raw_text)
    except json.JSONDecodeError:
        return SubmitResponse(
            success=False,
            code=-3,
            data={},
            error_msg=f"服务端返回非合法 JSON: {raw_text[:200]}",
            raw_text=raw_text,
        )

    code = res_json.get("code", -9999)
    err_msg = res_json.get("errMsg", "")
    data = res_json.get("data") or {}

    return SubmitResponse(
        success=(code == 0),
        code=code,
        data=data,
        error_msg=err_msg,
        raw_text=raw_text,
    )

