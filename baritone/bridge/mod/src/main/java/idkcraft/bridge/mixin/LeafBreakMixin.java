package idkcraft.bridge.mixin;

import idkcraft.bridge.BridgeMod;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

// Baritone API 1.18.0 IPlayerController (baritone.gg) delegates clickBlock
// and onPlayerDamageBlock here, after native auto-tool has picked a slot.
@Mixin(MultiPlayerGameMode.class)
abstract class LeafBreakMixin {
    @Inject(method = {"startDestroyBlock", "continueDestroyBlock"}, at = @At("HEAD"), cancellable = true)
    private void idkcraft$guardLeaves(BlockPos pos, Direction face, CallbackInfoReturnable<Boolean> result) {
        if (!BridgeMod.allowBreak.test(pos)) result.setReturnValue(false);
    }
}
