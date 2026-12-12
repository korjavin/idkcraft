package idkcraft.bridge;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import org.junit.jupiter.api.Test;

class ItemUseTest {
    @Test
    void clientThreadRequiresMatchingBucketIntent() {
        assertTrue(Look.allowsUse(null, "bread"));
        assertTrue(Look.allowsUse("bread", "bread"));
        assertFalse(Look.allowsUse("bread", "water_bucket"));
        for (String item : new String[]{"bucket", "water_bucket"}) {
            assertFalse(Look.allowsUse(null, item));
            assertTrue(Look.allowsUse(item, item));
            assertFalse(Look.allowsUse(item, "bread"));
        }
        assertFalse(Look.allowsUse("bucket", "water_bucket"));
        assertFalse(Look.allowsUse("water_bucket", "bucket"));
    }
}
