package idkcraft.bridge;

import static org.junit.jupiter.api.Assertions.assertEquals;

import net.minecraft.SharedConstants;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.data.registries.VanillaRegistries;
import net.minecraft.server.Bootstrap;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.enchantment.Enchantments;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import org.junit.jupiter.api.Test;

class LeafHandTest {
    @Test
    void rechecksLiveEnchantmentsAndNeverFallsBackToShears() {
        SharedConstants.tryDetectVersion();
        Bootstrap.bootStrap();
        var lookup = VanillaRegistries.createLookup();
        BuiltInRegistries.DATA_COMPONENT_INITIALIZERS.build(lookup).forEach(entry -> entry.apply());
        var silk = lookup.lookupOrThrow(Registries.ENCHANTMENT)
                .getOrThrow(Enchantments.SILK_TOUCH);
        ItemStack shears = new ItemStack(Items.SHEARS);
        ItemStack axe = new ItemStack(Items.IRON_AXE);
        ItemStack[] hotbar = {shears, axe, shears, shears, shears, shears, shears, shears, shears};
        var leaves = Blocks.OAK_LEAVES.defaultBlockState();
        var placed = leaves.setValue(BlockStateProperties.PERSISTENT, true);
        assertEquals(-1, Interact.leafSlot(placed, 0, i -> hotbar[i]));
        assertEquals(1, Interact.leafSlot(leaves, 0, i -> hotbar[i]));
        axe.enchant(silk, 1);
        assertEquals(-1, Interact.leafSlot(leaves, 1, i -> hotbar[i]));
        hotbar[8] = new ItemStack(Items.DIRT);
        assertEquals(8, Interact.leafSlot(leaves, 1, i -> hotbar[i]));
        hotbar[2] = ItemStack.EMPTY;
        assertEquals(2, Interact.leafSlot(leaves, 8, i -> hotbar[i]));
    }
}
