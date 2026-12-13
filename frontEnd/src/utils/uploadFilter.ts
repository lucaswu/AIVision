import { hasDicomMagic } from "./highBitImage";

export type UploadSkipReason = null | "nonImage" | "tooLarge";

/**
 * 选择阶段判定单个文件是否可上传。扩展名不在白名单时读文件头：
 * DICOM/DICONDE（无扩展名或厂商自定义扩展名）同样放行，由后端统一按 dcm 存储。
 */
export async function classifyUploadCandidate(
  file: Blob,
  options: {
    isAllowedByName: boolean;
    maxFileSizeBytes: number;
    onSniffedDicom?: (file: Blob) => void;
  }
): Promise<UploadSkipReason> {
  if (!options.isAllowedByName) {
    let isDicom = false;
    try {
      isDicom = await hasDicomMagic(file);
    } catch {
      isDicom = false;
    }
    if (!isDicom) return "nonImage";
    options.onSniffedDicom?.(file);
  }
  return file.size > options.maxFileSizeBytes ? "tooLarge" : null;
}
