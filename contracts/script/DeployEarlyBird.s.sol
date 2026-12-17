// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {Script, console2} from "forge-std/Script.sol";
import {EarlyBirdExecutor} from "../src/EarlyBirdExecutor.sol";

/// Deploy EarlyBirdExecutor with the BSC (chain 56) constants verified in docs/addresses.md.
/// Env: EB_OWNER (admin, ideally a cold wallet / multisig), EB_OPERATOR (executor wallet: signs trades,
/// receives gas deposits), EB_KEEPER (optional emergency seller), EB_MIN_WALLET_USDT (default 10e18),
/// EB_MAX_FEE_PER_TRADE (immutable cap, wei), EB_FEE_PER_TRADE (wei), EB_ADMIN_DELAY (seconds, >= 1h,
/// default 48h: operator/keeper changes and lot re-points wait this long).
///
///   forge script script/earlybird/DeployEarlyBird.s.sol --rpc-url <rpc> --broadcast --private-key <deployer>
contract DeployEarlyBird is Script {
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    bytes32 constant V2_INIT_HASH = 0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5;
    address constant V3_DEPLOYER = 0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9;
    bytes32 constant V3_INIT_HASH = 0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2;
    address constant VAULT = 0x238a358808379702088667322f80aC48bAd5e6c4;
    address constant CL_MANAGER = 0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b;

    function run() external returns (EarlyBirdExecutor ex) {
        require(block.chainid == 56 || block.chainid == 31337, "BSC or a BSC fork only");
        address owner = vm.envAddress("EB_OWNER");
        address operator = vm.envAddress("EB_OPERATOR");
        address keeper = vm.envOr("EB_KEEPER", address(0));
        uint256 minWallet = vm.envOr("EB_MIN_WALLET_USDT", uint256(10e18));
        uint256 maxFee = vm.envUint("EB_MAX_FEE_PER_TRADE");
        uint256 fee = vm.envUint("EB_FEE_PER_TRADE");
        uint256 delay = vm.envOr("EB_ADMIN_DELAY", uint256(48 hours));
        require(owner != operator, "owner must not be the operator (hot) wallet");
        require(operator.code.length == 0, "operator must be an EOA");
        require(WBNB.code.length > 0 && USDT.code.length > 0, "not BSC or a BSC fork");

        vm.startBroadcast();
        ex = new EarlyBirdExecutor(
            owner, operator, keeper, USDT, minWallet, maxFee, fee, delay,
            WBNB, V2_FACTORY, V2_INIT_HASH, V3_DEPLOYER, V3_INIT_HASH, VAULT, CL_MANAGER
        );
        vm.stopBroadcast();
        console2.log("EarlyBirdExecutor", address(ex));
    }
}
