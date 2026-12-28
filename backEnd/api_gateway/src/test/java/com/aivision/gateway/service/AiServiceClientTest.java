package com.aivision.gateway.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.HttpServerErrorException;
import org.springframework.web.client.ResourceAccessException;
import org.springframework.web.client.RestTemplate;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * AiServiceClient 与推理服务交互的完整流程（提交 → 轮询 → 取结果 → 释放），RestTemplate 用 mock 代替。
 */
class AiServiceClientTest {

    private static final String BASE = "http://inference";

    private AiServiceClient client;
    private RestTemplate restTemplate;
    private final ObjectMapper mapper = new ObjectMapper();

    @BeforeEach
    void setUp() {
        client = new AiServiceClient();
        restTemplate = mock(RestTemplate.class);
        ReflectionTestUtils.setField(client, "restTemplate", restTemplate);
        ReflectionTestUtils.setField(client, "inferenceServiceUrl", BASE);
        ReflectionTestUtils.setField(client, "timeoutMinutes", 1);
        client.submitRetryIntervalMs = 1;
        when(restTemplate.postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class)))
            .thenReturn(ResponseEntity.ok("{\"status\":\"accepted\"}"));
    }

    private void statusSequence(String inferenceTaskId, String... bodies) {
        ResponseEntity<String>[] rest = new ResponseEntity[bodies.length - 1];
        for (int i = 1; i < bodies.length; i++) {
            rest[i - 1] = ResponseEntity.ok(bodies[i]);
        }
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + inferenceTaskId + "/status"), eq(String.class)))
            .thenReturn(ResponseEntity.ok(bodies[0]), rest);
    }

    @Test
    void runBatchInference_ShouldReturnPerFileResultsAndErrorsAndReleaseTask() throws Exception {
        String id = "task-1-b1";
        statusSequence(id,
            "{\"status\":\"processing\",\"progress\":1,\"total\":3,\"stage\":\"running\"}",
            "{\"status\":\"completed\",\"progress\":3,\"total\":3}");
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/result"), eq(String.class)))
            .thenReturn(ResponseEntity.ok("{\"results\":["
                + "{\"image_path\":\"/app/data/files/p/a.dcm\",\"width\":100,\"height\":50,\"rois\":[{\"detections\":["
                + "{\"class_name\":\"porosity\",\"confidence\":0.9,\"bbox\":[1,2,3,4]}]}]},"
                + "{\"image_path\":\"/app/data/files/p/b.dcm\",\"error\":\"ValueError: 无法解码\"}"
                + "]}"));

        AiServiceClient.BatchInferenceResult result = client.runBatchInference(
            List.of("/p/a.dcm", "/p/b.dcm", "/p/c.dcm"), id, null, null, null);

        String a = result.getResults().get("/p/a.dcm");
        assertNotNull(a);
        assertEquals("气孔", mapper.readTree(a).path("results").get(0).path("strName").asText());
        assertEquals("1", mapper.readTree(a).path("metadata").path("total_defects").asText());
        assertEquals("ValueError: 无法解码", result.getErrors().get("/p/b.dcm"));
        assertEquals(AiServiceClient.MISSING_RESULT_ERROR, result.getErrors().get("/p/c.dcm"));
        verify(restTemplate).delete(BASE + "/inference/" + id);
    }

    @Test
    void runBatchInference_FailedStatus_ShouldThrowWithInferenceError() {
        String id = "task-2-b1";
        statusSequence(id, "{\"status\":\"failed\",\"error_message\":\"OSError: [Errno 28] No space left on device\"}");

        RuntimeException ex = assertThrows(RuntimeException.class,
            () -> client.runBatchInference(List.of("/p/a.dcm"), id, null, null, null));

        assertEquals(TaskErrorClassifier.DISK_FULL, TaskErrorClassifier.classify(ex).getCode());
        verify(restTemplate).delete(BASE + "/inference/" + id);
    }

    @Test
    void runBatchInference_StatusNotFound_ShouldReportInferenceRestarted() {
        String id = "task-3-b1";
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/status"), eq(String.class)))
            .thenThrow(HttpClientErrorException.create(HttpStatus.NOT_FOUND, "Not Found", null, null, null));

        RuntimeException ex = assertThrows(RuntimeException.class,
            () -> client.runBatchInference(List.of("/p/a.dcm"), id, null, null, null));

        assertEquals(TaskErrorClassifier.INFERENCE_RESTARTED, TaskErrorClassifier.classify(ex).getCode());
    }

    @Test
    void runBatchInference_TransientUnreachable_ShouldKeepPolling() {
        String id = "task-4-b1";
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/status"), eq(String.class)))
            .thenThrow(new ResourceAccessException("I/O error on GET request: Connection refused"))
            .thenReturn(ResponseEntity.ok("{\"status\":\"completed\",\"progress\":1,\"total\":1}"));
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/result"), eq(String.class)))
            .thenReturn(ResponseEntity.ok("{\"results\":[{\"image_path\":\"/app/data/files/p/a.dcm\",\"rois\":[]}]}"));

        AiServiceClient.BatchInferenceResult result = client.runBatchInference(List.of("/p/a.dcm"), id, null, null, null);

        assertTrue(result.getResults().containsKey("/p/a.dcm"), "短暂不可达后恢复，应正常拿到结果");
    }

    @Test
    void runBatchInference_UnreachableBeyondTolerance_ShouldFailAsUnavailable() {
        String id = "task-5-b1";
        client.unreachableToleranceMs = 0;
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/status"), eq(String.class)))
            .thenThrow(new ResourceAccessException("I/O error on GET request: Connection refused"));

        RuntimeException ex = assertThrows(RuntimeException.class,
            () -> client.runBatchInference(List.of("/p/a.dcm"), id, null, null, null));

        assertEquals(TaskErrorClassifier.INFERENCE_UNAVAILABLE, TaskErrorClassifier.classify(ex).getCode());
    }

    private static HttpServerErrorException runtimeNotReady() {
        return HttpServerErrorException.create(HttpStatus.SERVICE_UNAVAILABLE, "Service Unavailable", null,
            "{\"detail\":\"RUNTIME_NOT_READY: no active, prewarmed runtime set\"}".getBytes(), null);
    }

    private void completesWithOneResult(String id) {
        statusSequence(id, "{\"status\":\"completed\",\"progress\":1,\"total\":1}");
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/result"), eq(String.class)))
            .thenReturn(ResponseEntity.ok("{\"results\":[{\"image_path\":\"/app/data/files/p/a.dcm\",\"rois\":[]}]}"));
    }

    @Test
    void runBatchInference_SubmitRuntimeNotReadyBeyondWait_ShouldClassifyAsModelNotReady() {
        client.submitWaitSeconds = 0;
        when(restTemplate.postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class)))
            .thenThrow(runtimeNotReady());

        RuntimeException ex = assertThrows(RuntimeException.class,
            () -> client.runBatchInference(List.of("/p/a.dcm"), "task-6-b1", null, null, null));

        assertEquals(TaskErrorClassifier.MODEL_NOT_READY, TaskErrorClassifier.classify(ex).getCode());
    }

    @Test
    void runBatchInference_SubmitWhileModelWarmingUp_ShouldWaitAndSucceed() {
        // 现场复现：推理服务重启后预热约 1 分钟，期间点“继续执行”收到 503 RUNTIME_NOT_READY
        String id = "task-7-b1";
        when(restTemplate.postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class)))
            .thenThrow(runtimeNotReady(), runtimeNotReady())
            .thenReturn(ResponseEntity.ok("{\"status\":\"accepted\"}"));
        completesWithOneResult(id);

        AiServiceClient.BatchInferenceResult result = client.runBatchInference(List.of("/p/a.dcm"), id, null, null, null);

        assertTrue(result.getResults().containsKey("/p/a.dcm"), "模型就绪后应正常提交并拿到结果");
        verify(restTemplate, times(3)).postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class));
    }

    @Test
    void runBatchInference_SubmitWhileContainerRestarting_ShouldWaitAndSucceed() {
        String id = "task-8-b1";
        when(restTemplate.postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class)))
            .thenThrow(new ResourceAccessException("I/O error on POST request: Connection refused"))
            .thenThrow(HttpServerErrorException.create(HttpStatus.BAD_GATEWAY, "Bad Gateway", null, null, null))
            .thenReturn(ResponseEntity.ok("{\"status\":\"accepted\"}"));
        completesWithOneResult(id);

        AiServiceClient.BatchInferenceResult result = client.runBatchInference(List.of("/p/a.dcm"), id, null, null, null);

        assertTrue(result.getResults().containsKey("/p/a.dcm"));
        verify(restTemplate, times(3)).postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class));
    }

    @Test
    void runBatchInference_SubmitInternalError_ShouldNotRetry() {
        when(restTemplate.postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class)))
            .thenThrow(HttpServerErrorException.create(HttpStatus.INTERNAL_SERVER_ERROR, "Internal Server Error", null,
                "{\"detail\":\"OSError: [Errno 28] No space left on device\"}".getBytes(), null));

        RuntimeException ex = assertThrows(RuntimeException.class,
            () -> client.runBatchInference(List.of("/p/a.dcm"), "task-9-b1", null, null, null));

        assertEquals(TaskErrorClassifier.DISK_FULL, TaskErrorClassifier.classify(ex).getCode());
        verify(restTemplate, times(1)).postForEntity(eq(BASE + "/inference/submit"), any(), eq(String.class));
    }

    @Test
    void runBatchInference_ShouldForwardStandardSize() throws Exception {
        String id = "task-10-b1";
        statusSequence(id, "{\"status\":\"completed\",\"progress\":1,\"total\":1}");
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/result"), eq(String.class)))
            .thenReturn(ResponseEntity.ok("{\"results\":[{\"image_path\":\"/app/data/files/p/a.dcm\","
                + "\"width\":1000,\"height\":400,"
                + "\"rois\":[{\"detections\":["
                + "{\"class_name\":\"圆形缺陷\",\"confidence\":0.9,\"bbox\":[10,10,30,30],\"size\":\"20.00px\",\"length_px\":20.0,\"aspect_ratio\":1.0},"
                + "{\"class_name\":\"条形缺陷\",\"confidence\":0.85,\"bbox\":[50,10,170,30],\"size\":\"120.50px\",\"length_px\":120.5,\"aspect_ratio\":6.0}"
                + "]}]}]}"));

        AiServiceClient.BatchInferenceResult result = client.runBatchInference(
            List.of("/p/a.dcm"), id, null, null, null);

        String a = result.getResults().get("/p/a.dcm");
        assertNotNull(a);
        var root = mapper.readTree(a);
        assertEquals("圆形缺陷", root.path("results").get(0).path("strName").asText());
        assertEquals("20.00px", root.path("results").get(0).path("size").asText());
        assertEquals("条形缺陷", root.path("results").get(1).path("strName").asText());
        assertEquals("120.50px", root.path("results").get(1).path("size").asText());
        assertEquals(6.0, root.path("results").get(1).path("aspect_ratio").asDouble(), 1e-6);
    }

    @Test
    void runBatchInference_ShouldForwardGrayscaleDensityAndPixelValue() throws Exception {
        String id = "task-11-b1";
        statusSequence(id, "{\"status\":\"completed\",\"progress\":1,\"total\":1}");
        when(restTemplate.getForEntity(eq(BASE + "/inference/" + id + "/result"), eq(String.class)))
            .thenReturn(ResponseEntity.ok("{\"results\":[{\"image_path\":\"/app/data/files/p/a.dcm\","
                + "\"width\":1000,\"height\":400,"
                + "\"grayscale_density\":\"1.82-3.78\","
                + "\"grayscale_pixel_value\":\"30618-62668\","
                + "\"rois\":[]}]}"));

        AiServiceClient.BatchInferenceResult result = client.runBatchInference(
            List.of("/p/a.dcm"), id, null, null, null);

        String a = result.getResults().get("/p/a.dcm");
        assertNotNull(a);
        var meta = mapper.readTree(a).path("metadata");
        assertEquals("1.82-3.78", meta.path("grayscale_density").asText());
        assertEquals("30618-62668", meta.path("grayscale_pixel_value").asText());
    }
}
