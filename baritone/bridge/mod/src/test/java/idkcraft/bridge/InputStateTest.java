package idkcraft.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Map;
import org.junit.jupiter.api.Test;

class InputStateTest {
    @Test
    void horseExitOverridesMovementForMountedTicksOnly() {
        InputState s = new InputState();
        assertTrue(s.forTick(true).get("sneak"));
        assertFalse(s.forTick(false).anyHeld());
        s.apply(Map.of("forward", true, "jump", true));
        assertFalse(s.forTick(true).get("forward"));
        assertFalse(s.forTick(true).get("jump"));
        assertTrue(s.forTick(false).get("forward"));
        assertFalse(s.forTick(false).get("sneak"));
    }

    @Test
    void partialSetLeavesAbsentUnchanged() {
        InputState s = new InputState();
        assertTrue(s.apply(Map.of("forward", true, "jump", true)));
        assertTrue(s.apply(Map.of("forward", false)));
        assertFalse(s.get("forward"));
        assertTrue(s.get("jump")); // absent = unchanged
        assertTrue(s.anyHeld());
    }

    @Test
    void unknownKeyRejectsWholeDiff() {
        InputState s = new InputState();
        assertFalse(s.apply(Map.of("forward", true, "fly", true)));
        assertFalse(s.anyHeld());
    }

    @Test
    void releaseOnDisconnectClearsKeysAndResumesOnlyOurPause() {
        InputState s = new InputState();
        assertTrue(s.apply(Map.of("jump", true, "forward", true)));
        s.markPausedByInput();
        assertTrue(s.releaseOnDisconnect(), "our pause must be resumed on disconnect");
        assertFalse(s.anyHeld());
        assertFalse(s.isPausedByInput());
        // Second disconnect: nothing held, no pause of ours — no resume.
        assertFalse(s.releaseOnDisconnect());
    }

    @Test
    void releaseOnDisconnectLeavesForeignPauseAlone() {
        InputState s = new InputState();
        assertTrue(s.apply(Map.of("sneak", true)));
        assertFalse(s.releaseOnDisconnect(), "a pause we did not issue is not resumed");
        assertFalse(s.anyHeld());
    }

    @Test
    void clearReleasesAll() {
        InputState s = new InputState();
        assertTrue(s.apply(Map.of("sneak", true, "sprint", true)));
        s.clear();
        assertFalse(s.anyHeld());
        assertEquals(7, s.snapshot().size());
    }
}
