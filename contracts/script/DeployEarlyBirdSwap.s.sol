// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {Script, console2} from "forge-std/Script.sol";
import {EarlyBirdSwap} from "../src/EarlyBirdSwap.sol";

/// Deploy EarlyBirdSwap (Popular-tokens fee swap) with the BSC (chain 56) constants checked on-chain on
/// 2026-12-17 (V3 SwapRouter.factory() = the PancakeSwap V3 factory in docs/addresses.md, WETH9 = WBNB).
/// Env: EB_OWNER (admin: the cold wallet), EB_FEE_RECIPIENT (default EB_OWNER), EB_SWAP_FEE_BPS (default 30 = 0.3%,
/// max 100).
///
///   forge script script/earlybird/DeployEarlyBirdSwap.s.sol --rpc-url <rpc> --broadcast --slow --keystore <ks> ...
contract DeployEarlyBirdSwap is Script {
    address constant V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant V3_ROUTER = 0x1b81D678ffb9C0263b24A97847620C99d213eB14;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;

    function run() external returns (EarlyBirdSwap sw) {
        require(block.chainid == 56 || block.chainid == 31337, "BSC or a BSC fork only");
        address owner = vm.envAddress("EB_OWNER");
        address recipient = vm.envOr("EB_FEE_RECIPIENT", owner);
        uint256 fee = vm.envOr("EB_SWAP_FEE_BPS", uint256(30));
        require(fee <= 100, "fee above 1%");
        require(V2_ROUTER.code.length > 0 && V3_ROUTER.code.length > 0 && WBNB.code.length > 0 && USDT.code.length > 0, "not BSC or a BSC fork");

        vm.startBroadcast();
        sw = new EarlyBirdSwap(owner, V2_ROUTER, V3_ROUTER, WBNB, USDT, recipient, uint16(fee));
        vm.stopBroadcast();

        console2.log("EarlyBirdSwap", address(sw));
        console2.log("owner", owner);
        console2.log("fee recipient", recipient);
        console2.log("fee bps", fee);
    }
}
