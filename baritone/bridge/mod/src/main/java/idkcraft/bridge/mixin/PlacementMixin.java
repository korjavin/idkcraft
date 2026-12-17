package idkcraft.bridge.mixin;

import idkcraft.bridge.Chunks;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.block.state.BlockState;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(BlockItem.class)
abstract class PlacementMixin {
    @Inject(method = "placeBlock", at = @At("RETURN"), require = 1)
    private void idkcraft$placed(BlockPlaceContext context, BlockState state, CallbackInfoReturnable<Boolean> result) {
        if (result.getReturnValue() && context.getLevel().isClientSide()) {
            Chunks.predictedPlacement(context.getClickedPos(), state);
        }
    }
}
