import { encode as encodePng } from "fast-png";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  decodeImageFile,
  getDecodedPreviewUrl,
  hasDicomMagic,
  isHighBitPreviewCandidate,
  registerImageSource,
} from "./highBitImage";

const EXPLICIT_VR_LE = "1.2.840.10008.1.2.1";
const JPEG2000_LOSSLESS = "1.2.840.10008.1.2.4.90";

function padEven(bytes: number[]): number[] {
  return bytes.length % 2 === 0 ? bytes : [...bytes, 0];
}

function ascii(text: string): number[] {
  return Array.from(text, (c) => c.charCodeAt(0));
}

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff];
}

function u32(value: number): number[] {
  return [value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff];
}

function tag(group: number, element: number): number[] {
  return [...u16(group), ...u16(element)];
}

/** Explicit VR Little Endian 元素（短 VR：2 字节长度）。 */
function shortElement(group: number, element: number, vr: string, value: number[]): number[] {
  const padded = padEven(value);
  return [...tag(group, element), ...ascii(vr), ...u16(padded.length), ...padded];
}

/** 长 VR（OB/OW）：保留 2 字节 + 4 字节长度。 */
function longElement(group: number, element: number, vr: string, value: number[], undefinedLength = false): number[] {
  return [...tag(group, element), ...ascii(vr), 0, 0, ...u32(undefinedLength ? 0xffffffff : value.length), ...value];
}

/**
 * 构造最小 DICOM 文件（含 128 字节前导区和 DICM 标记）。
 * pixels 为 null 时生成 JPEG 2000 封装像素（浏览器 dicom-parser 无法解码的压缩格式）。
 */
function buildDicom(options: {
  rows: number;
  cols: number;
  pixels: number[] | null;
  photometric?: string;
}): Uint8Array {
  const { rows, cols, pixels, photometric = "MONOCHROME2" } = options;
  const transferSyntax = pixels ? EXPLICIT_VR_LE : JPEG2000_LOSSLESS;
  const meta = shortElement(0x0002, 0x0010, "UI", [...ascii(transferSyntax), 0]);
  const pixelData = pixels
    ? longElement(0x7fe0, 0x0010, "OW", pixels.flatMap(u16))
    : [
        ...longElement(0x7fe0, 0x0010, "OB", [], true),
        ...tag(0xfffe, 0xe000), ...u32(0), // 空 Basic Offset Table
        ...tag(0xfffe, 0xe000), ...u32(4), 1, 2, 3, 4, // 一个压缩帧
        ...tag(0xfffe, 0xe0dd), ...u32(0),
      ];
  const body = [
    ...shortElement(0x0028, 0x0002, "US", u16(1)),
    ...shortElement(0x0028, 0x0004, "CS", ascii(photometric)),
    ...shortElement(0x0028, 0x0010, "US", u16(rows)),
    ...shortElement(0x0028, 0x0011, "US", u16(cols)),
    ...shortElement(0x0028, 0x0100, "US", u16(16)),
    ...shortElement(0x0028, 0x0101, "US", u16(16)),
    ...shortElement(0x0028, 0x0103, "US", u16(0)),
    ...pixelData,
  ];
  return new Uint8Array([...new Array(128).fill(0), ...ascii("DICM"), ...meta, ...body]);
}

function dicomFile(name: string, bytes: Uint8Array, type = ""): File {
  return new File([bytes], name, { type, lastModified: Math.floor(Math.random() * 1e12) });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DICOM / DICONDE 识别", () => {
  it("按第 128 字节的 DICM 标记识别", async () => {
    const bytes = buildDicom({ rows: 1, cols: 1, pixels: [0] });
    expect(await hasDicomMagic(new Blob([bytes]))).toBe(true);
    expect(await hasDicomMagic(new Blob([new Uint8Array(300)]))).toBe(false);
    expect(await hasDicomMagic(new Blob([new Uint8Array(4)]))).toBe(false); // 文件太短
  });

  it("无扩展名、厂商扩展名需要走解码探测，浏览器原生格式不需要", () => {
    expect(isHighBitPreviewCandidate("IMG0001")).toBe(true);
    expect(isHighBitPreviewCandidate("scan.xrd")).toBe(true);
    expect(isHighBitPreviewCandidate("weld.diconde")).toBe(true);
    expect(isHighBitPreviewCandidate("a.png")).toBe(true);
    expect(isHighBitPreviewCandidate("a.tif")).toBe(true);
    expect(isHighBitPreviewCandidate("a.JPG")).toBe(false);
    expect(isHighBitPreviewCandidate("a.bmp")).toBe(false);
    expect(isHighBitPreviewCandidate(undefined)).toBe(false);
  });

  it("预览地址映射到服务端解码地址", () => {
    expect(getDecodedPreviewUrl("/api/v1/files/preview?FileId=f1&ProjectId=p1&UserId=u1")).toBe(
      "/api/v1/files/preview-decoded?FileId=f1&ProjectId=p1&UserId=u1"
    );
    expect(getDecodedPreviewUrl("/api/v1/files/thumbnail?FileId=f1")).toBeNull();
  });
});

describe("浏览器端解码未压缩 DICOM", () => {
  it("MONOCHROME2 保持原值", async () => {
    const file = dicomFile("a.dcm", buildDicom({ rows: 2, cols: 2, pixels: [100, 200, 300, 400] }));
    const entry = await decodeImageFile(file);
    expect(entry.format).toBe("dicom");
    expect(Array.from(entry.rawData)).toEqual([100, 200, 300, 400]);
  });

  it("MONOCHROME1 在数值范围内反相", async () => {
    const file = dicomFile(
      "a.dcm",
      buildDicom({ rows: 2, cols: 2, pixels: [100, 200, 300, 400], photometric: "MONOCHROME1" })
    );
    const entry = await decodeImageFile(file);
    expect(Array.from(entry.rawData)).toEqual([400, 300, 200, 100]);
  });

  it("无扩展名文件按文件头识别为 DICOM", async () => {
    const file = dicomFile("IMG0001", buildDicom({ rows: 1, cols: 2, pixels: [7, 9] }));
    const entry = await decodeImageFile(file);
    expect(entry.format).toBe("dicom");
    expect(Array.from(entry.rawData)).toEqual([7, 9]);
  });
});

describe("压缩 DICOM 回退到服务端解码", () => {
  const previewUrl = "/api/v1/files/preview?FileId=f1&ProjectId=p1&UserId=u1";

  function png16Response(values: number[], width: number, height: number, headers: Record<string, string>) {
    const png = encodePng({ width, height, data: new Uint16Array(values), depth: 16, channels: 1 });
    return new Response(png, { status: 200, headers: { "Content-Type": "image/png", ...headers } });
  }

  it("按响应头 offset/scale 还原真实像素值", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      png16Response([0, 1000, 2000, 65535], 2, 2, {
        "X-Pixel-Offset": "-1000",
        "X-Pixel-Scale": "0.5",
        "X-Bits-Stored": "14",
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const file = dicomFile("weld.diconde", buildDicom({ rows: 2, cols: 2, pixels: null }));
    registerImageSource(file, previewUrl);

    const entry = await decodeImageFile(file);

    expect(fetchMock).toHaveBeenCalledWith("/api/v1/files/preview-decoded?FileId=f1&ProjectId=p1&UserId=u1");
    expect(entry.format).toBe("dicom");
    expect(entry.bitDepth).toBe(14);
    expect(Array.from(entry.rawData)).toEqual([-1000, -500, 0, 31767.5]);
  });

  it("没有预览来源时保留原错误", async () => {
    const file = dicomFile("weld.dcm", buildDicom({ rows: 2, cols: 2, pixels: null }));
    await expect(decodeImageFile(file)).rejects.toThrow("暂不支持压缩 DICOM");
  });

  it("服务端解码失败时给出后端错误信息", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ Code: 422, Message: "DICOM 解码失败: 缺少 PixelData" }), {
          status: 422,
          headers: { "Content-Type": "application/json" },
        })
      )
    );
    const file = dicomFile("weld.dcm", buildDicom({ rows: 2, cols: 2, pixels: null }));
    registerImageSource(file, previewUrl);

    await expect(decodeImageFile(file)).rejects.toThrow("DICOM 服务端解码失败: DICOM 解码失败: 缺少 PixelData");
  });
});
