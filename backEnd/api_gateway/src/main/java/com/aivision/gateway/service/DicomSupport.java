package com.aivision.gateway.service;

import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;
import java.util.Set;

/**
 * DICOM / DICONDE 文件识别。
 *
 * <p>DICONDE（ASTM E2339）与 DICOM 文件结构相同。部分设备导出的文件没有扩展名或使用厂商自定义扩展名，
 * 此时按第 128 字节处的 "DICM" 标记识别。
 */
public final class DicomSupport {

    public static final Set<String> DICOM_EXTENSIONS = Set.of("dcm", "dicom", "dic", "diconde");
    public static final String DICOM_MIME_TYPE = "application/dicom";
    /** 按文件头识别出的 DICOM 统一以该扩展名存储，后续缩略图/推理链路按扩展名即可正确路由。 */
    public static final String NORMALIZED_EXTENSION = "dcm";

    private static final int MAGIC_OFFSET = 128;
    private static final byte[] MAGIC = {'D', 'I', 'C', 'M'};

    private DicomSupport() {
    }

    public static boolean isDicomExtension(String extension) {
        return extension != null && DICOM_EXTENSIONS.contains(extension.trim().toLowerCase(Locale.ROOT));
    }

    public static boolean hasDicomMagic(byte[] header) {
        if (header == null || header.length < MAGIC_OFFSET + MAGIC.length) {
            return false;
        }
        for (int i = 0; i < MAGIC.length; i++) {
            if (header[MAGIC_OFFSET + i] != MAGIC[i]) {
                return false;
            }
        }
        return true;
    }

    /** 读取流开头判断是否为 DICOM；调用方负责关闭流。 */
    public static boolean hasDicomMagic(InputStream in) throws IOException {
        return hasDicomMagic(in.readNBytes(MAGIC_OFFSET + MAGIC.length));
    }
}
