package idkcraft;

import java.util.*;
import org.bukkit.command.*;
import org.bukkit.entity.*;
import org.bukkit.event.*;
import org.bukkit.event.entity.*;
import org.bukkit.event.player.PlayerDropItemEvent;
import org.bukkit.inventory.ItemStack;
import org.bukkit.plugin.java.JavaPlugin;

// Observation only. Inventory mutations and pickup permissions stay vanilla.
public final class IdkReceipt extends JavaPlugin implements Listener {
    private static final class Order {
        final Player sender, recipient;
        final String nonce, material;
        final int requested;
        int dropped, received, collected;
        boolean armed, sealed, invalid;
        Order(Player sender, Player recipient, String[] args, int count) {
            this.sender = sender;
            this.recipient = recipient;
            nonce = args[0];
            material = args[2];
            requested = count;
        }
    }
    private record Drop(Order order, ItemStack original) {}
    private final Map<UUID, Order> orders = new HashMap<>();
    private final Map<UUID, Drop> drops = new HashMap<>();

    @Override public void onEnable() {
        getServer().getPluginManager().registerEvents(this, this);
    }

    @Override public boolean onCommand(CommandSender source, Command cmd, String label, String[] args) {
        if (!(source instanceof Player sender)) return true;
        UUID key = sender.getUniqueId();
        Order active = orders.get(key);
        if (active != null) {
            if (args.length != 2 || !args[0].equals(active.nonce) || active.sender != sender) return true;
            if (args[1].equals("cancel")) {
                active.invalid = true;
                finish(active);
            } else if (args[1].equals("end")) {
                if (active.dropped != active.requested) active.invalid = true;
                active.sealed = true;
                check(active);
            }
            return true;
        }
        if (args.length != 4 || !args[0].matches("[a-f0-9]{32}") || !args[2].matches("[a-z0-9_]{1,80}")) return true;
        int target, count;
        try {
            target = Integer.parseInt(args[1]);
            count = Integer.parseInt(args[3]);
        } catch (NumberFormatException ignored) { return true; }
        if (count < 1 || count > 2304) return true;
        for (Player p : sender.getWorld().getPlayers()) {
            if (p == sender || p.getEntityId() != target || p.getLocation().distanceSquared(sender.getLocation()) > 36) continue;
            Order o = new Order(sender, p, args, count);
            orders.put(key, o);
            // Commands can overtake already queued THROWs. Drain those before
            // opening a fresh window, including immediately after cancellation.
            getServer().getScheduler().runTaskLater(this, () -> {
                if (orders.get(key) != o || !sender.isOnline()) return;
                o.armed = true;
                sender.sendMessage("idkreceipt " + o.nonce + " ready");
            }, 2);
            getServer().getScheduler().runTaskLater(this, () -> finish(o), 100);
            break;
        }
        return true;
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void dropped(PlayerDropItemEvent event) {
        Order o = orders.get(event.getPlayer().getUniqueId());
        if (o == null || !o.armed || o.sealed || o.invalid || event.getPlayer() != o.sender) return;
        Item item = event.getItemDrop();
        ItemStack stack = item.getItemStack().clone();
        if (!stack.getType().getKey().getKey().equals(o.material) || stack.getAmount() > o.requested - o.dropped) {
            o.invalid = true;
            return;
        }
        o.dropped += stack.getAmount();
        drops.put(item.getUniqueId(), new Drop(o, stack));
        if (o.dropped == o.requested) o.sender.sendMessage("idkreceipt " + o.nonce + " dropped");
    }

    // Merging destroys per-order provenance. Leave untracked pairs untouched.
    @EventHandler(priority = EventPriority.HIGHEST, ignoreCancelled = true)
    public void merge(ItemMergeEvent event) {
        if (drops.containsKey(event.getEntity().getUniqueId()) || drops.containsKey(event.getTarget().getUniqueId()))
            event.setCancelled(true);
    }

    @EventHandler(priority = EventPriority.MONITOR, ignoreCancelled = true)
    public void picked(EntityPickupItemEvent event) {
        Item item = event.getItem();
        Drop d = drops.get(item.getUniqueId());
        if (d == null) return;
        Order o = d.order();
        ItemStack original = d.original();
        int remaining = event.getRemaining();
        int delta = original.getAmount() - remaining;
        // Paper temporarily exposes the quantity being taken during this event.
        if (remaining < 0 || delta <= 0 || !original.isSimilar(item.getItemStack())
                || item.getItemStack().getAmount() != delta) {
            o.invalid = true;
            return;
        }
        if (remaining == 0) drops.remove(item.getUniqueId());
        else original.setAmount(remaining);
        o.collected += delta;
        if (event.getEntity() == o.recipient) o.received += delta;
        check(o);
    }

    private void check(Order o) {
        if (o.sealed && (o.invalid || o.collected == o.dropped)) finish(o);
    }

    private void finish(Order o) {
        if (!orders.remove(o.sender.getUniqueId(), o)) return;
        drops.values().removeIf(d -> d.order() == o);
        if (o.sealed && !o.invalid && o.dropped == o.requested && o.sender.isOnline())
            o.sender.sendMessage("idkreceipt " + o.nonce + " " + o.dropped + " " + o.received);
    }
}
