package com.aivision.gateway.service;

import com.aivision.gateway.model.User;
import com.aivision.gateway.repository.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.test.util.ReflectionTestUtils;

import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

@ExtendWith(MockitoExtension.class)
class UserServiceAdminInitTest {

    @Mock
    private UserRepository userRepository;

    @InjectMocks
    private UserService userService;

    private final BCryptPasswordEncoder encoder = new BCryptPasswordEncoder();
    private User admin;

    @BeforeEach
    void setUp() {
        admin = new User("admin-001", "Admin", UserService.SEED_ADMIN_PASSWORD_HASH, User.Role.ADMIN);
        when(userRepository.findByUsername("Admin")).thenReturn(Optional.of(admin));
    }

    @Test
    void seedHashIsReplacedWithConfiguredPassword() {
        ReflectionTestUtils.setField(userService, "adminInitialPassword", "S3cure-Init!");

        userService.initializeAdminPasswordIfDefault();

        ArgumentCaptor<User> saved = ArgumentCaptor.forClass(User.class);
        verify(userRepository).save(saved.capture());
        assertTrue(encoder.matches("S3cure-Init!", saved.getValue().getPassword()));
    }

    @Test
    void seedHashFallsBackToPasswordWhenNotConfigured() {
        userService.initializeAdminPasswordIfDefault();

        ArgumentCaptor<User> saved = ArgumentCaptor.forClass(User.class);
        verify(userRepository).save(saved.capture());
        assertTrue(encoder.matches("password", saved.getValue().getPassword()));
    }

    @Test
    void legacyPasswordIsKeptWhenNotConfigured() {
        admin.setPassword(encoder.encode("password"));

        userService.initializeAdminPasswordIfDefault();

        verify(userRepository, never()).save(any());
    }

    @Test
    void legacyPasswordIsReplacedWhenConfigured() {
        admin.setPassword(encoder.encode("password"));
        ReflectionTestUtils.setField(userService, "adminInitialPassword", "S3cure-Init!");

        userService.initializeAdminPasswordIfDefault();

        ArgumentCaptor<User> saved = ArgumentCaptor.forClass(User.class);
        verify(userRepository).save(saved.capture());
        assertTrue(encoder.matches("S3cure-Init!", saved.getValue().getPassword()));
    }

    @Test
    void changedPasswordIsNeverTouched() {
        admin.setPassword(encoder.encode("my-own-password"));
        ReflectionTestUtils.setField(userService, "adminInitialPassword", "S3cure-Init!");

        userService.initializeAdminPasswordIfDefault();

        verify(userRepository, never()).save(any());
    }

    @Test
    void testEnvironmentWithPasswordConfiguredIsIdempotent() {
        admin.setPassword(encoder.encode("password"));
        ReflectionTestUtils.setField(userService, "adminInitialPassword", "password");

        userService.initializeAdminPasswordIfDefault();

        verify(userRepository, never()).save(any());
    }
}
