package com.aivision.gateway.service;

import com.aivision.gateway.config.FileUploadProperties;
import com.aivision.gateway.model.Directory;
import com.aivision.gateway.model.File;
import com.aivision.gateway.model.FileUploadResponse;
import com.aivision.gateway.model.Project;
import com.aivision.gateway.model.User;
import com.aivision.gateway.repository.DirectoryRepository;
import com.aivision.gateway.repository.FileRepository;
import com.aivision.gateway.repository.ProjectRepository;
import com.aivision.gateway.repository.UserRepository;
import com.aivision.gateway.service.storage.StorageStrategy;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.web.multipart.MultipartFile;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * DICONDE 上传：无扩展名 / 厂商自定义扩展名的文件按 "DICM" 文件头识别，统一以 dcm 存储并标注 application/dicom。
 */
@ExtendWith(MockitoExtension.class)
class FileServiceDicomUploadTest {

    @Mock private FileRepository fileRepository;
    @Mock private ProjectRepository projectRepository;
    @Mock private DirectoryRepository directoryRepository;
    @Mock private UserRepository userRepository;
    @Mock private FileUploadProperties fileUploadProperties;
    @Mock private StorageStrategy storageStrategy;
    @Mock private ThumbnailService thumbnailService;
    @Mock private UploadConfigService uploadConfigService;

    @InjectMocks
    private FileService fileService;

    @BeforeEach
    void setUp() {
        lenient().when(fileUploadProperties.getAllowedImageTypes())
            .thenReturn(List.of("jpg", "png", "tif", "dcm", "dicom", "dic", "diconde"));
    }

    static byte[] dicomBytes() {
        byte[] bytes = new byte[256];
        bytes[128] = 'D';
        bytes[129] = 'I';
        bytes[130] = 'C';
        bytes[131] = 'M';
        return bytes;
    }

    private static MultipartFile multipart(String name, byte[] content) {
        return new MockMultipartFile("File", name, "application/octet-stream", content);
    }

    @Test
    void allowedExtensionPassesWithoutSniffing() {
        assertEquals("diconde", fileService.resolveUploadExtension(multipart("weld.DICONDE", new byte[10])));
        assertEquals("png", fileService.resolveUploadExtension(multipart("a.png", new byte[10])));
    }

    @Test
    void extensionlessDicomRecognizedByMagic() {
        assertEquals("dcm", fileService.resolveUploadExtension(multipart("IMG0001", dicomBytes())));
    }

    @Test
    void vendorExtensionDicomRecognizedByMagic() {
        assertEquals("dcm", fileService.resolveUploadExtension(multipart("scan.xrd", dicomBytes())));
    }

    @Test
    void unsupportedFileRejected() {
        assertNull(fileService.resolveUploadExtension(multipart("notes.txt", "hello".getBytes())));
        assertNull(fileService.resolveUploadExtension(multipart("IMG0002", new byte[300])));
    }

    @Test
    void uploadStoresSniffedDicomAsDcmWithDicomMime() throws Exception {
        Project project = new Project();
        project.setProjectId("p1");
        project.setOwnerId("u1");
        User admin = new User();
        admin.setRole(User.Role.ADMIN);
        Directory directory = new Directory();
        directory.setDirId("d1");
        directory.setDirPath("/films");

        when(projectRepository.findById("p1")).thenReturn(Optional.of(project));
        when(userRepository.findById("u1")).thenReturn(Optional.of(admin));
        when(directoryRepository.findByDirIdAndProjectIdAndStatus(eq("d1"), eq("p1"), any()))
            .thenReturn(Optional.of(directory));
        when(uploadConfigService.getMaxTotalSizeBytes()).thenReturn(Long.MAX_VALUE);
        when(uploadConfigService.getMaxFileSizeBytes()).thenReturn(Long.MAX_VALUE);

        FileUploadResponse response = fileService.uploadFiles("p1", "u1", "d1",
            new MultipartFile[]{multipart("IMG0001", dicomBytes()), multipart("readme.txt", "x".getBytes())});

        assertEquals(1, response.getSuccessCount());
        assertEquals(1, response.getFailedCount());

        ArgumentCaptor<File> saved = ArgumentCaptor.forClass(File.class);
        verify(fileRepository).save(saved.capture());
        File file = saved.getValue();
        assertEquals("IMG0001", file.getOriginalName());
        assertEquals("dcm", file.getFileExtension());
        assertTrue(file.getStoredName().endsWith(".dcm"));
        assertEquals("application/dicom", file.getMimeType());
        verify(storageStrategy).upload(any(), argThat(path -> path.endsWith(".dcm")), eq("application/dicom"), anyLong());
    }
}
