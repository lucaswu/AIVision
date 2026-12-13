package com.aivision.gateway.service;

import com.aivision.gateway.model.File;
import com.aivision.gateway.service.storage.StorageStrategy;
import java.io.ByteArrayInputStream;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestTemplate;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.method;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

@ExtendWith(MockitoExtension.class)
class DicomPreviewServiceTest {

    @Mock
    private StorageStrategy storageStrategy;

    @InjectMocks
    private DicomPreviewService service;

    private MockRestServiceServer server;

    @BeforeEach
    void setUp() {
        RestTemplate restTemplate = new RestTemplate();
        server = MockRestServiceServer.bindTo(restTemplate).build();
        ReflectionTestUtils.setField(service, "restTemplate", restTemplate);
        ReflectionTestUtils.setField(service, "inferenceServiceUrl", "http://ai");
    }

    private static File dicomFile(String extension) {
        File file = new File();
        file.setFileId("f1");
        file.setFilePath("/p1/u1/films/f1." + extension);
        file.setFileExtension(extension);
        return file;
    }

    @Test
    void decodesViaUploadAndPassesThroughPixelHeaders() throws Exception {
        when(storageStrategy.resolveSharedPath(anyString())).thenReturn(null);
        when(storageStrategy.download(anyString())).thenReturn(new ByteArrayInputStream(new byte[]{1, 2, 3}));

        HttpHeaders headers = new HttpHeaders();
        headers.add("X-Pixel-Offset", "-1000.0");
        headers.add("X-Pixel-Scale", "1.0");
        headers.add("X-Bits-Stored", "16");
        headers.add("X-Transfer-Syntax", "1.2.840.10008.1.2.4.90");
        headers.add("X-Unrelated", "drop-me");
        server.expect(requestTo("http://ai/dicom/decode-png16"))
            .andExpect(method(HttpMethod.POST))
            .andRespond(withSuccess(new byte[]{(byte) 0x89, 'P', 'N', 'G'}, MediaType.IMAGE_PNG).headers(headers));

        DicomPreviewService.DecodedImage decoded = service.decodeToPng16(dicomFile("dcm"));

        server.verify();
        assertArrayEquals(new byte[]{(byte) 0x89, 'P', 'N', 'G'}, decoded.getPngBytes());
        assertEquals("-1000.0", decoded.getHeaders().get("X-Pixel-Offset"));
        assertEquals("1.2.840.10008.1.2.4.90", decoded.getHeaders().get("X-Transfer-Syntax"));
        assertFalse(decoded.getHeaders().containsKey("X-Unrelated"));
    }

    @Test
    void undecodableFileMapsToDedicatedException() throws Exception {
        when(storageStrategy.resolveSharedPath(anyString())).thenReturn(null);
        when(storageStrategy.download(anyString())).thenReturn(new ByteArrayInputStream(new byte[]{1}));
        server.expect(requestTo("http://ai/dicom/decode-png16"))
            .andRespond(withStatus(HttpStatus.BAD_REQUEST).body("{\"detail\":\"DICOM 缺少 PixelData\"}")
                .contentType(MediaType.APPLICATION_JSON));

        DicomPreviewService.UndecodableDicomException ex = assertThrows(
            DicomPreviewService.UndecodableDicomException.class, () -> service.decodeToPng16(dicomFile("diconde")));
        assertTrue(ex.getMessage().contains("PixelData"));
    }

    @Test
    void nonDicomFileRejectedWithoutCallingInference() {
        assertThrows(DicomPreviewService.NotDicomException.class, () -> service.decodeToPng16(dicomFile("png")));
        server.verify();
        verifyNoInteractions(storageStrategy);
    }
}
