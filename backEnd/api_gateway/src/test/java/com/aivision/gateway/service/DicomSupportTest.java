package com.aivision.gateway.service;

import java.io.ByteArrayInputStream;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.*;

class DicomSupportTest {

    @Test
    void detectsMagicAtOffset128() throws Exception {
        byte[] bytes = FileServiceDicomUploadTest.dicomBytes();
        assertTrue(DicomSupport.hasDicomMagic(bytes));
        assertTrue(DicomSupport.hasDicomMagic(new ByteArrayInputStream(bytes)));
    }

    @Test
    void rejectsShortOrWrongHeader() throws Exception {
        assertFalse(DicomSupport.hasDicomMagic(new byte[131]));
        assertFalse(DicomSupport.hasDicomMagic(new byte[300]));
        assertFalse(DicomSupport.hasDicomMagic((byte[]) null));
        assertFalse(DicomSupport.hasDicomMagic(new ByteArrayInputStream("DICM".getBytes())));
    }

    @Test
    void dicomExtensions() {
        assertTrue(DicomSupport.isDicomExtension("DCM"));
        assertTrue(DicomSupport.isDicomExtension("diconde"));
        assertFalse(DicomSupport.isDicomExtension("png"));
        assertFalse(DicomSupport.isDicomExtension(null));
    }
}
