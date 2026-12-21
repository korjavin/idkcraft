# Optional Paper delivery receipts

The V2 bring path keeps its existing behavior until `BOT_DELIVERY_RECEIPTS=1`.
The plugin watches ordinary inventory throws. It never gives, removes or
teleports items. It cancels merges involving a watched entity for at most
100 server ticks so that another drop cannot be credited. Share orders and
self acquisition do not use this protocol.

Build with JDK 25 from this directory, using the libraries from a booted
Paper 26.1.2 server. Set PAPER_HOME to that server directory first.

```sh
out=$(mktemp -d)
javac -proc:none -cp "$(find "$PAPER_HOME/libraries" -name '*.jar' | paste -sd: -)" -d "$out" IdkReceipt.java
jar cf "$out/IdkReceipt.jar" -C "$out" idkcraft -C . plugin.yml
```

Install that jar in the server plugins directory and restart Paper.
Grant only the V2 couriers `idkreceipt.observe` through the server permission
manager. It defaults to false. Enable the flag in the bot environment and
recreate the bots. To roll back, clear the flag and recreate the bots before
removing the jar and restarting Paper.

The bridge sends a private command with a fresh nonce, recipient entity ID,
material and count before an inventory batch. It waits for the server to
acknowledge the order before throwing and for the exact dropped count before
sending the seal. Slash commands may otherwise overtake inventory packets.
Paper waits two ticks before arming each new order to let queued throws drain.
Cancellation and timeout send a best-effort cancel for that nonce alone.
Paper observes only the sending player and tracks
dropped entity UUIDs. A recipient pickup contributes the observed quantity
less any remainder, including partial pickups. The plugin sends the courier
a final receipt only for a sealed batch with the expected total.
The bot waits up to seven seconds across the entire order. A lost event,
missing plugin, partial pickup or interrupted call leaves delivery unverified.
The order stops without repeating the throw. After a timeout, items may still
be in the world. Check the recipient inventory before issuing a new order.

## Native test

Use an isolated, disposable, offline Paper 26.1.2 server bound to IPv4 loopback
on a nonprivileged port. The test removes dropped items and clears all three
fixture players. Run it only on a fresh world. Create a flat platform at Y=70
covering X and Z from -10 to 10. Set peaceful difficulty and disable mob spawning.
Use a test-only copy of plugin.yml with permission default set to op and grant
Courier operator on this disposable server only. Start Paper reading stdin
from a named pipe called `console` in the server root and keep the pipe open.
After installing the repository bot dependencies run from that server root

```sh
node "$REPO/paper/receipt/native.cjs" --disposable-receipt-rig
```

The test uses actual inventory THROW packets from three local clients.
It checks cancellation and replacement, single and full-stack throws,
wrong player, partial pickup, concurrent same-material drops, timeout,
wrong material and missing end marker cases. A failed assertion exits nonzero.
