package idkcraft.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import org.junit.jupiter.api.Test;

class EventRegistrationTest {
    @Test
    void delayedStartupAndRetryForwardEachOrderOnce() {
        var events = new BridgeServer.EventRegistration();
        var client = new ArrayDeque<Runnable>();
        // Baritone 1.18 IEventBus.registerEventListener adds a listener per
        // call. Model its onReceivePacket fanout for accepted chat packets.
        var listeners = new ArrayList<Consumer<String>>();
        var forwarded = new ArrayList<String>();
        Runnable init = () -> events.install(() -> listeners.add(forwarded::add));
        var first = CompletableFuture.runAsync(init, client::add);
        assertThrows(TimeoutException.class, () -> first.get(0, TimeUnit.MILLISECONDS));
        var retry = CompletableFuture.runAsync(init, client::add);
        while (!client.isEmpty()) client.remove().run();
        first.join();
        retry.join();
        assertEquals(1, listeners.size());

        var orders = List.of("lighthouse forget", "build lighthouse 42", "build lighthouse 42");
        orders.forEach(order -> listeners.forEach(listener -> listener.accept(order)));
        assertEquals(orders, forwarded);
    }

    @Test
    void failedRegistrationCanRetry() {
        var events = new BridgeServer.EventRegistration();
        assertThrows(IllegalStateException.class, () -> events.install(() -> {
            throw new IllegalStateException();
        }));
        var installed = new ArrayList<Boolean>();
        events.install(() -> installed.add(true));
        assertEquals(1, installed.size());
    }
}
