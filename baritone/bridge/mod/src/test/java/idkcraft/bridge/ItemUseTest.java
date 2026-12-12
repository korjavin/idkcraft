package idkcraft.bridge;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertEquals;
import com.google.gson.JsonObject;
import net.minecraft.SharedConstants;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.Bootstrap;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.LiquidBlock;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import org.junit.jupiter.api.Test;

class ItemUseTest {
    @Test
    void scoopRequiresTheExactPlainSourceHit() throws Rpc.RpcException {
        SharedConstants.tryDetectVersion();
        Bootstrap.bootStrap();
        var params = new JsonObject();
        var p = new JsonObject();
        params.add("expectedSource", p);
        p.addProperty("x", -1);
        p.addProperty("y", 2);
        p.addProperty("z", 3);
        var target = new BlockPos(-1, 2, 3);
        assertEquals(target, Look.expectedSource(params, "bucket"));
        assertThrows(Rpc.RpcException.class, () -> Look.expectedSource(params, "water_bucket"));
        p.addProperty("x", -1.5);
        assertThrows(Rpc.RpcException.class, () -> Look.expectedSource(params, "bucket"));

        var at = Vec3.atCenterOf(target);
        var hit = new BlockHitResult(at, Direction.UP, target, false);
        var water = Blocks.WATER.defaultBlockState();
        assertTrue(Look.matchesSource(target, hit, water));
        assertFalse(Look.matchesSource(target.below(), hit, water));
        assertFalse(Look.matchesSource(target, BlockHitResult.miss(at, Direction.UP, target), water));
        assertFalse(Look.matchesSource(target, hit, water.setValue(LiquidBlock.LEVEL, 1)));
        assertFalse(Look.matchesSource(target, hit, Blocks.LAVA.defaultBlockState()));
        assertFalse(Look.matchesSource(target, hit, Blocks.STONE.defaultBlockState()));
    }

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
