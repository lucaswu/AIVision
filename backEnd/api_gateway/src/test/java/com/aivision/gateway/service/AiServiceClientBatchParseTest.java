package com.aivision.gateway.service;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

/**
 * 推理结果解析：按完整路径匹配、单张失败带原因、缺失结果记为失败（不补空结果）。
 */
class AiServiceClientBatchParseTest {

    private final AiServiceClient client = new AiServiceClient();
    private final ObjectMapper mapper = new ObjectMapper();

    private JsonNode json(String raw) throws Exception {
        return mapper.readTree(raw);
    }

    @Test
    void sameFileNameInDifferentDirectories_ShouldMatchByFullPath() throws Exception {
        List<String> expected = List.of("/p/u/dirA/001.dcm", "/p/u/dirB/001.dcm");
        JsonNode root = json("{\"results\":["
            + "{\"image_path\":\"/app/data/files/p/u/dirB/001.dcm\",\"width\":10,\"height\":10,\"rois\":[]},"
            + "{\"image_path\":\"/app/data/files/p/u/dirA/001.dcm\",\"width\":20,\"height\":20,\"rois\":[]}"
            + "]}");

        AiServiceClient.BatchInferenceResult result = client.parseInferenceResults(root, expected, "t-b1");

        assertTrue(result.getErrors().isEmpty());
        assertEquals(20, mapper.readTree(result.getResults().get("/p/u/dirA/001.dcm")).path("metadata").path("width").asInt());
        assertEquals(10, mapper.readTree(result.getResults().get("/p/u/dirB/001.dcm")).path("metadata").path("width").asInt());
    }

    @Test
    void errorEntry_ShouldBecomeFileError() throws Exception {
        List<String> expected = List.of("/p/u/a.dcm", "/p/u/b.dcm");
        JsonNode root = json("{\"results\":["
            + "{\"image_path\":\"/app/data/files/p/u/a.dcm\",\"rois\":[]},"
            + "{\"image_path\":\"/app/data/files/p/u/b.dcm\",\"error\":\"ValueError: DICOM 解码失败\"}"
            + "]}");

        AiServiceClient.BatchInferenceResult result = client.parseInferenceResults(root, expected, "t-b1");

        assertTrue(result.getResults().containsKey("/p/u/a.dcm"));
        assertFalse(result.getResults().containsKey("/p/u/b.dcm"));
        assertEquals("ValueError: DICOM 解码失败", result.getErrors().get("/p/u/b.dcm"));
    }

    @Test
    void missingResult_ShouldBeErrorNotEmptyResult() throws Exception {
        List<String> expected = List.of("/p/u/a.dcm", "/p/u/missing.dcm");
        JsonNode root = json("{\"results\":[{\"image_path\":\"/app/data/files/p/u/a.dcm\",\"rois\":[]}]}");

        AiServiceClient.BatchInferenceResult result = client.parseInferenceResults(root, expected, "t-b1");

        assertFalse(result.getResults().containsKey("/p/u/missing.dcm"),
            "缺失结果不能补成空结果，否则会被当成无缺陷");
        assertEquals(AiServiceClient.MISSING_RESULT_ERROR, result.getErrors().get("/p/u/missing.dcm"));
    }

    @Test
    void ambiguousFileNameFallback_ShouldNotGuess() throws Exception {
        // 路径结构对不上时，只有文件名唯一才按文件名匹配；同名时宁可记为缺失也不串结果
        List<String> expected = List.of("/p/u/dirA/001.dcm", "/p/u/dirB/001.dcm");
        JsonNode root = json("{\"results\":[{\"image_path\":\"/elsewhere/001.dcm\",\"rois\":[]}]}");

        AiServiceClient.BatchInferenceResult result = client.parseInferenceResults(root, expected, "t-b1");

        assertTrue(result.getResults().isEmpty());
        assertEquals(2, result.getErrors().size());
    }
}
