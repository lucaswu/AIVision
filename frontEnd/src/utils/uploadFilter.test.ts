import { describe, expect, it, vi } from "vitest";
import { classifyUploadCandidate } from "./uploadFilter";

function dicomBlob(size = 256): Blob {
  const bytes = new Uint8Array(size);
  bytes.set([0x44, 0x49, 0x43, 0x4d], 128); // "DICM"
  return new Blob([bytes]);
}

describe("classifyUploadCandidate", () => {
  it("白名单扩展名直接放行，不读文件头", async () => {
    const onSniffedDicom = vi.fn();
    const result = await classifyUploadCandidate(new Blob(["x"]), {
      isAllowedByName: true,
      maxFileSizeBytes: 100,
      onSniffedDicom,
    });
    expect(result).toBeNull();
    expect(onSniffedDicom).not.toHaveBeenCalled();
  });

  it("扩展名不在白名单但文件头是 DICOM：放行并记录", async () => {
    const file = dicomBlob();
    const onSniffedDicom = vi.fn();
    const result = await classifyUploadCandidate(file, {
      isAllowedByName: false,
      maxFileSizeBytes: 1000,
      onSniffedDicom,
    });
    expect(result).toBeNull();
    expect(onSniffedDicom).toHaveBeenCalledWith(file);
  });

  it("非图片文件忽略", async () => {
    const result = await classifyUploadCandidate(new Blob([new Uint8Array(300)]), {
      isAllowedByName: false,
      maxFileSizeBytes: 1000,
    });
    expect(result).toBe("nonImage");
  });

  it("超过大小限制忽略（含按文件头识别的 DICOM）", async () => {
    expect(await classifyUploadCandidate(new Blob(["12345"]), { isAllowedByName: true, maxFileSizeBytes: 4 })).toBe(
      "tooLarge"
    );
    expect(await classifyUploadCandidate(dicomBlob(256), { isAllowedByName: false, maxFileSizeBytes: 100 })).toBe(
      "tooLarge"
    );
  });
});
