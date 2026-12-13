package com.aivision.gateway.service;

import com.aivision.gateway.model.File;
import com.aivision.gateway.service.storage.StorageStrategy;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.annotation.PostConstruct;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.ByteArrayResource;
import org.springframework.http.HttpEntity;
import org.springframework.http.HttpHeaders;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Service;
import org.springframework.util.LinkedMultiValueMap;
import org.springframework.util.MultiValueMap;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestTemplate;

/**
 * 服务端解码 DICOM/DICONDE 供审图器显示。
 *
 * <p>浏览器端 dicom-parser 只能读未压缩像素；DICONDE 设备常用 JPEG 无损 / JPEG-LS / JPEG 2000 压缩，
 * 由推理服务（python-gdcm）解码成 16 位灰度 PNG，前端再按响应头里的 offset/scale 还原真实像素值。
 */
@Service
public class DicomPreviewService {

    private static final Logger logger = LoggerFactory.getLogger(DicomPreviewService.class);

    /** 推理服务返回、需要透传给前端的像素还原参数。 */
    public static final List<String> PASSTHROUGH_HEADERS =
        List.of("X-Pixel-Offset", "X-Pixel-Scale", "X-Bits-Stored", "X-Transfer-Syntax");

    @Value("${thumbnail.http.connect-timeout-ms:5000}")
    private int httpConnectTimeoutMs;

    @Value("${thumbnail.http.read-timeout-ms:120000}")
    private int httpReadTimeoutMs;

    @Value("${ai-services.inference-url:http://ai-inference:8000}")
    private String inferenceServiceUrl;

    @Autowired
    private StorageStrategy storageStrategy;

    private RestTemplate restTemplate;

    @PostConstruct
    void initRestTemplate() {
        SimpleClientHttpRequestFactory factory = new SimpleClientHttpRequestFactory();
        factory.setConnectTimeout(httpConnectTimeoutMs);
        factory.setReadTimeout(httpReadTimeoutMs);
        this.restTemplate = new RestTemplate(factory);
    }

    /** 文件不是 DICOM/DICONDE。 */
    public static class NotDicomException extends RuntimeException {
        public NotDicomException(String message) {
            super(message);
        }
    }

    /** 文件本身无法解码（损坏、缺像素数据、不支持的编码），推理服务返回 4xx。 */
    public static class UndecodableDicomException extends RuntimeException {
        public UndecodableDicomException(String message, Throwable cause) {
            super(message, cause);
        }
    }

    /** 解码结果：16 位灰度 PNG 与像素还原参数。 */
    public static class DecodedImage {
        private final byte[] pngBytes;
        private final Map<String, String> headers;

        public DecodedImage(byte[] pngBytes, Map<String, String> headers) {
            this.pngBytes = pngBytes;
            this.headers = headers;
        }

        public byte[] getPngBytes() {
            return pngBytes;
        }

        public Map<String, String> getHeaders() {
            return headers;
        }
    }

    /**
     * @throws NotDicomException 文件不是 DICOM/DICONDE
     * @throws UndecodableDicomException 推理服务判定文件无法解码
     */
    public DecodedImage decodeToPng16(File file) throws Exception {
        if (!DicomSupport.isDicomExtension(file.getFileExtension())) {
            throw new NotDicomException("仅 DICOM/DICONDE 文件支持服务端解码预览");
        }
        try {
            ResponseEntity<byte[]> response = requestDecode(file);
            byte[] body = response.getBody();
            if (!response.getStatusCode().is2xxSuccessful() || body == null || body.length == 0) {
                throw new IllegalStateException("推理服务未返回有效的解码图像");
            }
            Map<String, String> headers = new LinkedHashMap<>();
            for (String name : PASSTHROUGH_HEADERS) {
                String value = response.getHeaders().getFirst(name);
                if (value != null) {
                    headers.put(name, value);
                }
            }
            return new DecodedImage(body, headers);
        } catch (HttpClientErrorException e) {
            // 推理服务 4xx：文件本身无法解码（损坏、缺像素数据等），属于文件问题而非服务故障
            throw new UndecodableDicomException("DICOM 解码失败: " + e.getResponseBodyAsString(), e);
        }
    }

    private ResponseEntity<byte[]> requestDecode(File file) throws Exception {
        String sharedPath = storageStrategy.resolveSharedPath(file.getFilePath());
        if (sharedPath != null && !sharedPath.isBlank() && java.nio.file.Files.exists(java.nio.file.Paths.get(sharedPath))) {
            try {
                MultiValueMap<String, Object> body = new LinkedMultiValueMap<>();
                body.add("path", sharedPath);
                return post("/dicom/decode-png16-path", body);
            } catch (HttpClientErrorException e) {
                throw e;
            } catch (Exception e) {
                logger.warn("DicomPreviewService: 按路径解码失败，回退为流式上传, fileId={}, reason={}",
                    file.getFileId(), e.getMessage());
            }
        }

        byte[] originalBytes;
        try (InputStream is = storageStrategy.download(file.getFilePath())) {
            originalBytes = is.readAllBytes();
        }
        String filename = file.getFileId() + "." + file.getFileExtension();
        ByteArrayResource resource = new ByteArrayResource(originalBytes) {
            @Override
            public String getFilename() {
                return filename;
            }
        };
        HttpHeaders partHeaders = new HttpHeaders();
        partHeaders.setContentType(MediaType.APPLICATION_OCTET_STREAM);
        partHeaders.setContentDispositionFormData("file", filename);

        MultiValueMap<String, Object> body = new LinkedMultiValueMap<>();
        body.add("file", new HttpEntity<>(resource, partHeaders));
        return post("/dicom/decode-png16", body);
    }

    private ResponseEntity<byte[]> post(String path, MultiValueMap<String, Object> body) {
        HttpHeaders headers = new HttpHeaders();
        headers.setContentType(MediaType.MULTIPART_FORM_DATA);
        return restTemplate.postForEntity(inferenceServiceUrl + path, new HttpEntity<>(body, headers), byte[].class);
    }
}
