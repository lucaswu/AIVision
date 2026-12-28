# AIVision 改动与技术说明

本文档记录项目中的关键改动、标定参数、数据口径与运维方法，便于后续回溯、部署和年度复校。

---

## 2026-12-29：缺陷等级自动判定与圆形/条形缺陷信息完善

### 1. 改动概览与提交记录

| Commit | 分支 | 说明 |
| --- | --- | --- |
| `427d4e9` | `deploy` | `feat(defect)`：裂纹、未熔合自动判Ⅳ级；圆形缺陷尺寸同时显示长径和点数；修正斜向条形误判；底片等级和第三方综合评定结果不再给出无依据的结论 |

依据标准：NB/T 47013.2-2015《承压设备无损检测 第 2 部分：射线检测》（含 2018 年第 1 号修改单）。本次不改数据库表结构，不新增输入项。

### 2. 等级判定规则

| 缺陷类型 | 等级 | 原因 |
| --- | --- | --- |
| 裂纹、未熔合 | 自动填“四级”（Ⅳ级） | 标准第 6、7 章：Ⅰ、Ⅱ、Ⅲ级接头均不允许存在，与尺寸、壁厚无关 |
| 未焊透、条形、圆形、咬边、内凹、其他 | 留空，人工选择 | 评级所需的壁厚、材质、接头类型、缺陷深度等数据，系统中没有或不完整 |

- **生效时机**：AI 识别入库、审图器手工标注、修改缺陷类型、打开等级为空的旧记录。
- **不覆盖人工等级**：旧记录已有等级时保持不变。但把缺陷类型改成裂纹或未熔合时，会改为“四级”。
- **由裂纹、未熔合改为其他类型**：自动填的“四级”会清空，需要重新人工选择。
- **旧数据**：没有批量修改数据库。打开旧底片时会在界面上补等级，随后续保存写入数据库。

### 3. 缺陷尺寸与类型

- **圆形缺陷尺寸**：已定标显示 `2.50mm / 3点`，未定标显示像素长径，如 `27.33px`。
- **点数换算（表 12，钢/镍/铜）**：不适用于钛（钛用表 21）。

  | 长径/mm | ≤1 | >1~2 | >2~3 | >3~4 | >4~6 | >6~8 | >8 |
  | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
  | 点数 | 1 | 2 | 3 | 6 | 10 | 15 | 25 |

- **小缺陷**：标准 6.1.5.5 规定的“不计点数”取决于壁厚，目前未实现，≤1mm 一律记 1 点。
- **圆形/条形区分（3.6、3.7）**：长宽比 ≤3 为圆形，>3 为条形。有分割轮廓时按最小外接矩形计算；检测模式只有水平框，斜向缺陷仍可能误判。只复核 AI 结果，不改人工选择的类型。
- **几何信息**：分割轮廓以 `polygon` 存入 `defect_record.geometry`，画布显示轮廓；水平框仍存为 `rect`。

### 4. 第三方报告接口变化（需通知对接方）

| 字段 | 之前 | 现在 |
| --- | --- | --- |
| `QualityLevel` | 有缺陷返回 `III`，无缺陷返回 `I` | 不再自动填写，没有人工评定时为空 |
| `EvaluationResult` | 审图保存后返回整段推理 JSON；已确认但没填结论时返回“合格” | 有人工结论返回结论；没有则返回“待评定”，检测未完成返回“检测中” |
| `DefectLevel` | AI 结果为空 | 裂纹、未熔合返回“四级” |
| `DefectSize` | 圆形缺陷定标后为 `3点` | `2.50mm / 3点` |

完整说明见 `report-integration-api.md`。

### 5. 主要文件

- **推理端**：`model/weld/utils/defect_sizing.py`
- **网关**：`backEnd/api_gateway/src/main/java/com/aivision/gateway/service/` 下的 `TaskProcessService.java`（入库、等级、长宽比）、`TaskService.java`（报告接口）、`AiServiceClient.java`
- **前端**：`frontEnd/src/pages/project-detail/components/` 下的 `defectStandardSizing.ts`（尺寸、点数、等级规则）、`imageEditorDefectHydration.ts`、`ImageEditorViewer.tsx`

> 圆形/条形判定和等级规则在多端各有一份实现，修改时要同步：长宽比在 Python 和 Java，等级在 Java 和前端，点数表在 Python 和前端。

### 6. 部署与验证

三个服务都有改动，需要一起更新：

```bash
./rebuild.sh ai backend frontend
```

已完成的任务不会自动更新类型、轮廓和底片等级，需要重新执行检测任务。

```bash
# 推理端
(cd model/weld && python3 -m unittest tests.test_defect_sizing)

# 前端类型检查与单测
(cd frontEnd && npx tsc -b --noEmit && npx vitest run)

# 网关（宿主机没有 mvn，用 Docker；复制到临时目录，避免污染源码目录）
GW=$(mktemp -d) && cp -r backEnd/api_gateway/pom.xml backEnd/api_gateway/src "$GW"/
docker run --rm -u "$(id -u):$(id -g)" -v "$GW":/app -v "$HOME/.m2/repository":/repo -w /app \
  maven:3.9-eclipse-temurin-17 mvn -o -q -Dmaven.repo.local=/repo -Duser.home=/tmp test
```

2026-12-29 的测试结果：

- 前端 122 项全部通过；推理端尺寸计算 6 项中 5 项通过、1 项因本机缺少推理依赖跳过。
- 网关 108 项中有 2 项失败：`FileServiceTest.testUploadFiles_Success`、`UserServiceTest.testUpdateUserWithPermissions`。改动前的代码上同样失败，与本次修改无关。
- 尚未在浏览器中实际操作，也没有用真实底片跑过推理，部署后需要各验证一次。

---

## 2026-12-28 ~ 2026-12-29：底片黑度标定曲线拟合与全链路接入

### 1. 改动概览与提交记录

| Commit | 分支 | 说明 |
| --- | --- | --- |
| `cbdb277` | `deploy` | `feat(density): 基于标准密度片负片灰度拟合黑度转换曲线并接入焊缝推理` — 新增 PCHIP 标定模块、接入 `weld_locaiont_0/1` 与 `run_inference_pipeline.py`、新增可复现标定脚本与单元测试 |
| `6119af3` | `deploy` | `feat(density): 负片采样灰度写入底片像素值并调整审图器黑度与双丝分辨率位置` — 推理端输出 `grayscale_pixel_value`，Java 网关透传并落库到 `FilmPixelValue`，前端互换“底片黑度”与“双丝分辨率”位置 |

改动背景：此前推理端直接把采样区的原始像素灰度区间（如 `25190-55446`）写入“底片黑度”（`FilmDensity`），而“底片像素值”（`FilmPixelValue`）为空。本次改为在统一负片口径下使用标准密度片拟合曲线换算真实光学黑度 `D`，同时把采样区负片中位灰度区间写入“底片像素值”。

---

### 2. 核心极性约定（负片口径，严禁搞反）

- **已确认口径**：所有底片在测定前统一执行负片处理，16-bit 满量程下：
  $$G_{\text{neg}} = 65535 - \text{raw}$$
  即：**光学黑度越高（透光越少）→ 负片灰度值越高**。
- **不同输入源的统一转换（`to_negative_16bit_gray`）**：
  - 16-bit 扫描底片（TIFF/PNG）与 DICOM `MONOCHROME2`：执行 `65535.0 - raw`。
  - DICOM `MONOCHROME1`（原始高值即亮/高透光，`dicom_io.read_dicom` 标记 `invert=True`）：传入 `already_inverted=True`，**不再二次反相**。
  - 8-bit / 12-bit / 14-bit 图像：按位深满量程 `(1 << bits_stored) - 1` 反相后线性缩放到 16-bit 标定域 `[0, 65535]`。
  - **严禁使用单图 `(img_max + img_min) - arr`**：会因每张底片自身极值不同而破坏标定曲线的绝对灰度基准。
- **防二次反相约定**：`run_inference_pipeline._load_density_image` 返回负片图后，调用 `compute_grayscale_loc0/1` 必须显式传入 `is_negative_16bit=True`；仅当加载异常回退到 8-bit `corrected_img` 时置为 `False`。

---

### 3. 标准密度片标定数据与拟合模型

#### 3.1 标定来源
- 校准证书：中国测试技术研究院 `校准字第202608103746号`（`/home/lucas/项目/密度卡的结果.jpg`）
  - 测量不确定度：`U = 0.02`（`D < 4.00`, `k = 2`）；`U = 0.03`（`4.00 ≤ D ≤ 5.10`, `k = 2`）
  - 均匀性：`≤ 0.01`
  - 建议复校周期：**12 个月**
- 标准密度片底片：`/home/lucas/项目/密度片底片.tif`（`4790×1104`，16-bit `uint16` 无压缩，`600 DPI`）
- 负片对照文件：`/home/lucas/项目/密度片底图_revert.tif`（`65535 - raw`，与原图逐像素校验完全一致）
- 阶梯中心网格拟合（基于清晰的 2–8 阶）：`cx = -354.70 * k + 4810.77`，`cy = -6.23 * k + 635.23`

#### 3.2 13 阶梯提取结果（中心 `50×50` 像素中位数）

| 阶梯 | 标准黑度 `D` | `cx` | `cy` | 负片灰度中位 `G_neg` | 原图中位 `raw` | 参与拟合 | 说明 |
| ---: | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| 1 | `0.22` | 4456 | 629 | `0.0` | `65535.0` | 使用 | `raw=65535` 满量程饱和边界 |
| 2 | `0.71` | 4101 | 623 | `6825.0` | `58710.0` | 使用 | 有效单调点 |
| 3 | `1.04` | 3747 | 617 | `14052.0` | `51483.0` | 使用 | 有效单调点 |
| 4 | `1.55` | 3392 | 610 | `24964.0` | `40571.0` | 使用 | 有效单调点 |
| 5 | `2.07` | 3037 | 604 | `35806.0` | `29729.0` | 使用 | 有效单调点 |
| 6 | `2.39` | 2683 | 598 | `43197.5` | `22337.5` | 使用 | 有效单调点 |
| 7 | `2.72` | 2328 | 592 | `49776.5` | `15758.5` | 使用 | 有效单调点 |
| 8 | `3.06` | 1973 | 585 | `55104.0` | `10431.0` | 使用 | 有效单调点 |
| 9 | `3.52` | 1618 | 579 | `60619.5` | `4915.5` | 使用 | 有效单调点 |
| 10 | `4.00` | 1264 | 573 | `63784.0` | `1751.0` | 使用 | 有效单调点 |
| 11 | `4.40` | 909 | 567 | `64797.0` | `738.0` | 使用 | 有效单调上限（`Dmax ≈ 4.4`） |
| 12 | `4.67` | 554 | 560 | `63745.0` | `1790.0` | 剔除 | 暗端杂散光/量程回落，非单调 |
| 13 | `5.09` | 200 | 554 | `63174.0` | `2361.0` | 剔除 | 暗端杂散光/量程回落，非单调 |

#### 3.3 拟合算法与精度
- **算法**：纯 NumPy Fritsch-Carlson / Brodlie 保形单调分段三次 Hermite 插值（PCHIP），与 `scipy.interpolate.PchipInterpolator` 在 `[0, 64797]` 上最大差异 `< 1e-12`，不增加 `scipy` 运行时依赖。
- **边界策略**：
  - `G_neg ≤ 0.0`：钳位至 `0.22`。
  - `G_neg > 64797.0`：沿末端正斜率 `d[-1] ≈ 0.0004538 / gray` 做线性切线外推，保证全域 `[0, 65535]` 严格单调递增，`G_neg = 65535` 时约 `4.73`。
- **留一交叉验证（LOO-CV，阶梯 2–10）**：
  - 全段：`RMSE = 0.0538`，`MaxAbs = 0.1382`（位于 `D = 4.00` 暗端拐点）
  - 核心焊缝黑度区间（`D = 1.55–3.52`）：误差仅 `-0.0258 ~ +0.0106`（与证书不确定度 `U = 0.02` 同量级）

---

### 4. 全链路数据流与改动文件

#### 4.1 字段映射与采样口径
每个 `20×50` 像素采样块（椭圆焊缝 12/3/6/9 点钟关键点，或直线焊缝左/中/右位置）对负片灰度取**中位数**（抵抗单像素坏点/噪点）后查曲线换算光学黑度。

| 推理端输出字段 | 网关 `metadata` | `TaskFile` / 数据库 | 含义与示例 |
| --- | --- | --- | --- |
| `grayscale_density` | `metadata.grayscale_density` | `FilmDensity` (`film_density`) | 光学黑度区间，如 `"1.82-3.78"` |
| `grayscale_pixel_value` | `metadata.grayscale_pixel_value` | `FilmPixelValue` (`film_pixel_value`) | 采样块负片中位灰度区间，如 `"30618-62668"` |
| `grayscale_density_regions` | `metadata.grayscale_density_regions` | `VisionResult` 内嵌 | 保留原有 `x, y, w, h, bbox, center_x, center_y, label, source`，新增 `gray_neg_median/mean/min/max` 与 `density` |

> 报告预览页（`ReportPreviewPage.tsx`）和 CSV 导出（`ReportService.java`）直接读取 `FilmPixelValue` 与 `FilmDensity`，自动同步生效。

#### 4.2 涉及文件清单
- **推理端（Python）**
  - `model/weld/utils/film_density.py`：标定常量、PCHIP 转换器 `FilmDensityCalibrator`、`to_negative_16bit_gray()`、`summarize_density_patches()`
  - `model/weld/utils/weld_locaiont_0.py`：椭圆关键点/直线兜底采样接入负片转换与黑度汇总，支持 `is_negative_16bit` 参数
  - `model/weld/utils/weld_locaiont_1.py`：直线三区采样接入负片转换与黑度汇总，支持 `is_negative_16bit` 参数
  - `model/weld/run_inference_pipeline.py`：`_load_density_image` 转 16-bit 负片后按 `is_negative_16bit=True` 采样；输出 `grayscale_density`、`grayscale_pixel_value`、`grayscale_density_regions`
  - `model/weld/scripts/calibrate_film_density.py`：可复现标定提取、LOO-CV 校验、JSON 导出与真实底片验证脚本
  - `model/weld/tests/test_film_density.py`：标定单调性/边界、SciPy 对照、JSON 加载、极性/位深、抗坏点与本地密度片集成测试
- **网关端（Java）**
  - `backEnd/api_gateway/src/main/java/com/aivision/gateway/service/AiServiceClient.java`：透传 `metadata.grayscale_pixel_value`
  - `backEnd/api_gateway/src/main/java/com/aivision/gateway/service/TaskProcessService.java`：落库 `tf.setFilmPixelValue(...)`
  - `backEnd/api_gateway/src/test/java/com/aivision/gateway/service/AiServiceClientTest.java`：新增 `runBatchInference_ShouldForwardGrayscaleDensityAndPixelValue`
- **前端（React / TypeScript）**
  - `frontEnd/src/pages/project-detail/components/ImageEditorViewer.tsx`：将“底片黑度（含显示结果按钮）”与“双丝分辨率（含手动选择按钮）”互换位置，调整后顺序为：
    1. `片号`
    2. `部件规格`
    3. `检验日期`
    4. `底片像素值`
    5. `底片黑度` + `显示结果`
    6. `归一化信噪比` + `手动选择`
    7. `双丝分辨率` + `手动选择`
    8. `像质计灵敏度` + `显示结果`

---

### 5. 部署、验证与年度复校指南

#### 5.1 部署生效
`ai-detection-inference`、`ai-detection-gateway`、`ai-detection-frontend` 的代码均为镜像内构建（非宿主机代码目录挂载）。改动后需重建并滚动更新对应服务：

```bash
./rebuild.sh ai backend frontend
```

> **注意**：已执行完成的检测任务结果已写入数据库（如旧版任务里 `FilmDensity` 仍为原始灰度 `25190-55446`），**必须重新发起/重跑检测任务**才会更新为换算后的光学黑度与负片灰度。

#### 5.2 验证命令
```bash
# Python 单元测试（不依赖 sklearn）
python3 -m unittest discover -s model/weld/tests -p "test_film_density.py" -v
python3 -m unittest discover -s model/weld/tests -p "test_defect_sizing.py" -v
python3 -m unittest discover -s model/weld/tests -p "test_dicom_io.py" -v

# 标定脚本与真实底片 sanity check
python3 model/weld/scripts/calibrate_film_density.py --sample-dir /home/lucas/项目/16bit

# 前端类型检查与单测
cd frontEnd && npx tsc --noEmit && npm test -- src/pages/project-detail/components/imageEditorFileState.test.ts src/pages/project-detail/components/imageEditorPersistence.test.ts
```

已验证的真实底片端到端输出参考（`/home/lucas/项目/16bit`，同底片 `.DCM` / `.png` / `.tif` 结果完全一致）：
- `G-007.DCM` / `.png` / `.tif`：负片灰度 `48310-62832`，黑度 `2.64-3.81`（左/中/右：`3.11 / 2.64 / 3.81`）
- `G-008.DCM` / `.png` / `.tif`：负片灰度 `18944-64904`，黑度 `1.27-4.45`（左/中/右：`1.42 / 4.45 / 1.27`）
- `G-009.DCM` / `.png` / `.tif` / `_DICONDE.dcm`：负片灰度 `30618-62668`，黑度 `1.82-3.78`（左/中/右：`3.62 / 1.82 / 3.78`）

#### 5.3 年度复校与热更新
重新送校获得新证书或更换扫描仪后，可用标定脚本导出外部 JSON：

```bash
python3 model/weld/scripts/calibrate_film_density.py \
  --tif /path/to/new_step_wedge.tif \
  --output-json /path/to/film_density_cal.json
```

在推理服务环境变量中设置以下路径即可覆盖内置曲线（无需修改代码）：

```bash
FILM_DENSITY_CALIBRATION_PATH=/path/to/film_density_cal.json
```

> Java 网关单测提示：宿主机未安装 `mvn` / 未配置 `JAVA_HOME`，`AiServiceClientTest` 在通过 Docker 构建网关镜像时会执行编译验证。
