package com.haebi.subtitle;

import org.junit.Test;

import static org.junit.Assert.*;

public class FileGenerationSettingsTest {
    @Test public void unsetUpgradeInheritsOnlyAnActivePersonalConnection() {
        assertEquals("personal", FileGenerationSettings.initialMode("personal", true));
        assertEquals("unset", FileGenerationSettings.initialMode("personal", false));
        assertEquals("unset", FileGenerationSettings.initialMode("relay", true));
    }

    @Test public void existingSelectionIsKeptWhenItsModelIsDeleted() {
        String korean = "vosk-model-small-ko-0.22";
        String english = "vosk-model-small-en-us-0.15";
        assertEquals(korean, FileGenerationSettings.chooseModel(korean, "en", model -> model.id.equals(english)).id);
    }

    @Test public void usesAnInstalledModelBeforeRecommendingAnotherDownload() {
        String japanese = "vosk-model-small-ja-0.22";
        assertEquals(japanese, FileGenerationSettings.chooseModel("", "ko", model -> model.id.equals(japanese)).id);
        assertEquals("en", FileGenerationSettings.chooseModel("", "en", model -> false).language);
        assertNull(FileGenerationSettings.chooseModel("", "es", model -> false));
    }

    @Test public void explicitPersonalChoiceCannotUseAnActiveRelay() {
        FileGenerationSettings.requireCloudMode("personal", "personal");
        FileGenerationSettings.requireCloudMode("relay", "relay");
        FileGenerationSettings.requireCloudMode("", "relay");
        assertThrows(IllegalArgumentException.class, () -> FileGenerationSettings.requireCloudMode("personal", "relay"));
        assertThrows(IllegalArgumentException.class, () -> FileGenerationSettings.requireCloudMode("relay", "personal"));
        assertThrows(IllegalArgumentException.class, () -> FileGenerationSettings.requireCloudMode("local", "personal"));
    }
}
