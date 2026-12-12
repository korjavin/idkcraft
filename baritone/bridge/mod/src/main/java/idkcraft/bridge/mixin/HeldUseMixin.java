package idkcraft.bridge.mixin;

import idkcraft.bridge.BridgeMod;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Minecraft.class)
abstract class HeldUseMixin {
    // The bridge keeps keyUse down solely to continue an existing use.
    // Vanilla can start a fresh click after a swap BEFORE our post-tick
    // release. Explicit RPCs call gameMode.useItem directly.
    @Inject(method = "startUseItem", at = @At("HEAD"), cancellable = true, require = 1)
    private void idkcraft$noRepeatUse(CallbackInfo ci) {
        if (BridgeMod.holdingUse.getAsBoolean()) ci.cancel();
    }
}
