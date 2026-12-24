// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import "forge-std/Test.sol";
import {EarlyBirdSwap} from "../src/EarlyBirdSwap.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/**
 * BSC-fork tests for the Popular-tokens fee swap: real PancakeSwap V2 and V3 pools. Needs BSC_FORK_URL
 * (contracts/test.sh reads it from .env). Every test checks the contract keeps nothing between calls.
 */
/// A V3 router that only takes half the input (a pool that runs out of liquidity) and pays a fixed amount out.
contract HalfFillRouter {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata p) external payable returns (uint256) {
        address tokenIn = address(bytes20(p.path[0:20]));
        address tokenOut = address(bytes20(p.path[p.path.length - 20:]));
        IERC20(tokenIn).transferFrom(msg.sender, address(this), p.amountIn / 2);
        IERC20(tokenOut).transfer(p.recipient, 1e18);
        return 1e18;
    }
}

contract EarlyBirdSwapTest is Test {
    address constant V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant V3_ROUTER = 0x1b81D678ffb9C0263b24A97847620C99d213eB14; // PancakeSwap V3 SwapRouter
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant ETH = 0x2170Ed0880ac9A755fd29B2688956BD959F933F8;
    address constant SOL = 0x570A5D26f7765Ecb712C0924E4De545B89fD43dF;
    address constant BTCB = 0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c;
    address constant CAKE = 0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82;

    EarlyBirdSwap sw;
    address owner = makeAddr("eb.swap.owner");
    address cold = makeAddr("eb.swap.cold");
    address user = makeAddr("eb.swap.user");
    uint16 constant FEE = 30; // 0.3%

    function setUp() public {
        string memory url = vm.envOr("BSC_FORK_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true, "BSC_FORK_URL not set");
            return;
        }
        uint256 blk = vm.envOr("BSC_FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(url);
        else vm.createSelectFork(url, blk);
        sw = new EarlyBirdSwap(owner, V2_ROUTER, V3_ROUTER, WBNB, USDT, cold, FEE);
        vm.deal(user, 10 ether);
        deal(USDT, user, 10_000e18);
        vm.prank(user);
        IERC20(USDT).approve(address(sw), type(uint256).max);
    }

    // ------------------------------------------------------------------ helpers

    function _p2(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        (p[0], p[1]) = (a, b);
    }

    function _p3(address a, address b, address c) internal pure returns (address[] memory p) {
        p = new address[](3);
        (p[0], p[1], p[2]) = (a, b, c);
    }

    function _v3(address a, uint24 f, address b) internal pure returns (bytes memory) {
        return abi.encodePacked(a, f, b);
    }

    function _v3(address a, uint24 f, address b, uint24 g, address c) internal pure returns (bytes memory) {
        return abi.encodePacked(a, f, b, g, c);
    }

    function _empty(address t) internal view {
        assertEq(IERC20(t).balanceOf(address(sw)), 0, "contract keeps no token");
    }

    function _noBalances(address t) internal view {
        _empty(t);
        _empty(WBNB);
        _empty(USDT);
        assertEq(address(sw).balance, 0, "contract keeps no BNB");
    }

    function _dl() internal view returns (uint256) {
        return block.timestamp + 300;
    }

    // ------------------------------------------------------------------ buys

    function test_buyV2_withBNB_feeInBNB_tokensToUser() public {
        uint256 coldBefore = cold.balance;
        vm.prank(user);
        sw.buyV2{value: 1 ether}(_p2(WBNB, ETH), 1 ether, 1, _dl());
        assertEq(cold.balance - coldBefore, 0.003 ether, "0.3% of the BNB to the cold wallet");
        assertGt(IERC20(ETH).balanceOf(user), 0, "ETH to the member");
        _noBalances(ETH);
    }

    function test_buyV2_withUSDT_viaBNB() public {
        vm.prank(user);
        sw.buyV2(_p3(USDT, WBNB, CAKE), 100e18, 1, _dl());
        assertEq(IERC20(USDT).balanceOf(cold), 0.3e18, "0.3% of the USDT");
        assertGt(IERC20(CAKE).balanceOf(user), 0);
        assertEq(IERC20(USDT).balanceOf(user), 9_900e18);
        _noBalances(CAKE);
    }

    function test_buyV3_withUSDT_twoHops() public {
        vm.prank(user);
        sw.buyV3(_v3(USDT, 100, WBNB, 500, SOL), 100e18, 1, _dl());
        assertEq(IERC20(USDT).balanceOf(cold), 0.3e18);
        assertGt(IERC20(SOL).balanceOf(user), 0);
        _noBalances(SOL);
    }

    function test_buyV3_withBNB() public {
        uint256 coldBefore = cold.balance;
        vm.prank(user);
        sw.buyV3{value: 1 ether}(_v3(WBNB, 500, BTCB), 1 ether, 1, _dl());
        assertEq(cold.balance - coldBefore, 0.003 ether);
        assertGt(IERC20(BTCB).balanceOf(user), 0);
        _noBalances(BTCB);
    }

    function test_buy_minOut_reverts_and_nothing_moves() public {
        vm.prank(user);
        vm.expectRevert();
        sw.buyV2(_p2(USDT, CAKE), 100e18, type(uint256).max, _dl());
        assertEq(IERC20(USDT).balanceOf(user), 10_000e18, "member keeps their USDT");
        assertEq(IERC20(USDT).balanceOf(cold), 0, "no fee on a failed swap");
    }

    // ------------------------------------------------------------------ sells

    function test_sellV2_toUSDT_feeFromOutput() public {
        deal(ETH, user, 1e18);
        uint256 usdtBefore = IERC20(USDT).balanceOf(user);
        vm.startPrank(user);
        IERC20(ETH).approve(address(sw), 1e18);
        sw.sellV2(_p2(ETH, USDT), 1e18, 1, _dl(), false);
        vm.stopPrank();
        uint256 got = IERC20(USDT).balanceOf(user) - usdtBefore;
        uint256 fee = IERC20(USDT).balanceOf(cold);
        assertGt(got, 0);
        assertEq(fee, ((got + fee) * FEE) / 10_000, "0.3% of the proceeds");
        assertEq(IERC20(ETH).balanceOf(user), 0);
        _noBalances(ETH);
    }

    function test_sellV3_toNativeBNB() public {
        deal(SOL, user, 10e18);
        uint256 bnbBefore = user.balance;
        uint256 coldBefore = cold.balance;
        vm.startPrank(user);
        IERC20(SOL).approve(address(sw), 10e18);
        sw.sellV3(_v3(SOL, 500, WBNB), 10e18, 1, _dl(), true);
        vm.stopPrank();
        uint256 got = user.balance - bnbBefore;
        uint256 fee = cold.balance - coldBefore;
        assertGt(got, 0, "BNB to the member");
        assertEq(fee, ((got + fee) * FEE) / 10_000);
        _noBalances(SOL);
    }

    function test_sell_minOut_is_after_fee() public {
        deal(ETH, user, 1e18);
        vm.startPrank(user);
        IERC20(ETH).approve(address(sw), 1e18);
        vm.expectRevert();
        sw.sellV2(_p2(ETH, USDT), 1e18, 1_000_000e18, _dl(), false);
        vm.stopPrank();
        assertEq(IERC20(ETH).balanceOf(user), 1e18);
    }

    // ------------------------------------------------------------------ guards

    function test_rejects_bad_paths() public {
        vm.startPrank(user);
        vm.expectRevert(EarlyBirdSwap.BadPath.selector);
        sw.buyV2(_p2(CAKE, ETH), 1e18, 1, _dl()); // input not a base asset
        vm.expectRevert(EarlyBirdSwap.BadPath.selector);
        sw.buyV2(_p2(USDT, USDT), 1e18, 1, _dl()); // same token in and out
        vm.expectRevert(EarlyBirdSwap.BadPath.selector);
        sw.sellV2(_p2(ETH, CAKE), 1e18, 1, _dl(), false); // output not a base asset
        vm.expectRevert(EarlyBirdSwap.BadPath.selector);
        sw.buyV3(hex"1234", 1e18, 1, _dl());
        vm.expectRevert(EarlyBirdSwap.BadPath.selector);
        sw.buyV3(_v3(ETH, 500, USDT), 1e18, 1, _dl()); // buy must start from a base asset
        vm.expectRevert(EarlyBirdSwap.BadPath.selector);
        sw.sellV3(_v3(USDT, 500, USDT), 1e18, 1, _dl(), false); // same token in and out
        vm.stopPrank();
    }

    function test_rejects_bad_bnb_amount() public {
        vm.prank(user);
        vm.expectRevert(EarlyBirdSwap.BadAmount.selector);
        sw.buyV2{value: 1 ether}(_p2(WBNB, ETH), 2 ether, 1, _dl());
        vm.prank(user);
        vm.expectRevert(EarlyBirdSwap.BadAmount.selector);
        sw.buyV2{value: 1 ether}(_p2(USDT, ETH), 1 ether, 1, _dl()); // BNB sent on a USDT route
    }

    function test_expired_and_paused() public {
        vm.prank(user);
        vm.expectRevert(EarlyBirdSwap.Expired.selector);
        sw.buyV2(_p2(USDT, CAKE), 1e18, 1, block.timestamp - 1);
        vm.prank(owner);
        sw.setPaused(true);
        vm.prank(user);
        vm.expectRevert(EarlyBirdSwap.IsPaused.selector);
        sw.buyV2(_p2(USDT, CAKE), 1e18, 1, _dl());
    }

    function test_owner_only_and_fee_cap() public {
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, user));
        sw.setFee(10);
        vm.prank(owner);
        vm.expectRevert(EarlyBirdSwap.BadFee.selector);
        sw.setFee(101);
        vm.prank(owner);
        sw.setFee(0);
        vm.prank(user);
        sw.buyV2(_p2(USDT, CAKE), 100e18, 1, _dl());
        assertEq(IERC20(USDT).balanceOf(cold), 0, "fee 0: nothing taken");
        vm.expectRevert(EarlyBirdSwap.BadFee.selector);
        new EarlyBirdSwap(owner, V2_ROUTER, V3_ROUTER, WBNB, USDT, cold, 101);
    }

    function test_bnb_row_sell_usdt_for_bnb_fee_in_bnb() public {
        uint256 bnb0 = user.balance;
        uint256 cold0 = cold.balance;
        vm.prank(user);
        sw.sellV3(_v3(USDT, 100, WBNB), 100e18, 1, _dl(), true); // USDT in, BNB out
        uint256 got = user.balance - bnb0;
        uint256 fee = cold.balance - cold0;
        assertGt(got, 0);
        assertEq(fee, ((got + fee) * FEE) / 10_000, "0.3% of the BNB out");
        assertEq(IERC20(USDT).balanceOf(user), 9_900e18);
        _noBalances(USDT);
    }

    function test_bnb_row_buy_usdt_with_bnb_fee_in_bnb() public {
        uint256 cold0 = cold.balance;
        vm.prank(user);
        sw.buyV2{value: 1 ether}(_p2(WBNB, USDT), 1 ether, 1, _dl()); // BNB in, USDT out
        assertEq(cold.balance - cold0, 0.003 ether);
        assertGt(IERC20(USDT).balanceOf(user), 10_000e18);
        _noBalances(USDT);
    }

    function test_partial_fill_refunds_the_unused_input() public {
        HalfFillRouter half = new HalfFillRouter();
        EarlyBirdSwap sw2 = new EarlyBirdSwap(owner, V2_ROUTER, address(half), WBNB, USDT, cold, FEE);
        deal(CAKE, address(half), 10e18);
        vm.startPrank(user);
        IERC20(USDT).approve(address(sw2), type(uint256).max);
        sw2.buyV3(_v3(USDT, 500, CAKE), 100e18, 1, _dl());
        vm.stopPrank();
        // fee 0.3 on 100; the router took half of the 99.7 left; the other half came back to the member
        assertEq(IERC20(USDT).balanceOf(address(half)), 49.85e18);
        assertEq(IERC20(USDT).balanceOf(user), 10_000e18 - 0.3e18 - 49.85e18);
        assertEq(IERC20(USDT).balanceOf(address(sw2)), 0, "nothing stranded");
        assertEq(IERC20(USDT).allowance(address(sw2), address(half)), 0, "allowance cleared");
        assertEq(IERC20(CAKE).balanceOf(user), 1e18);

        // paid in BNB: the unused part comes back as BNB
        uint256 bnb0 = user.balance;
        vm.prank(user);
        sw2.buyV3{value: 1 ether}(_v3(WBNB, 500, CAKE), 1 ether, 1, _dl());
        assertEq(bnb0 - user.balance, 1 ether - 0.4985 ether, "0.997/2 BNB refunded");
        assertEq(IERC20(WBNB).balanceOf(address(sw2)), 0);
        assertEq(address(sw2).balance, 0);
    }

    function test_renounce_disabled() public {
        vm.prank(owner);
        vm.expectRevert(EarlyBirdSwap.NotAllowed.selector);
        sw.renounceOwnership();
        assertEq(sw.owner(), owner);
    }

    function test_router_allowance_cleared_after_swaps() public {
        vm.prank(user);
        sw.buyV3(_v3(USDT, 100, WBNB, 500, SOL), 100e18, 1, _dl());
        assertEq(IERC20(USDT).allowance(address(sw), V3_ROUTER), 0);
        vm.prank(user);
        sw.buyV2(_p3(USDT, WBNB, CAKE), 100e18, 1, _dl());
        assertEq(IERC20(USDT).allowance(address(sw), V2_ROUTER), 0);
    }

    function test_rescue_goes_to_recipient_only() public {
        deal(CAKE, address(sw), 5e18);
        vm.prank(user);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, user));
        sw.rescue(CAKE);
        vm.prank(owner);
        sw.rescue(CAKE);
        assertEq(IERC20(CAKE).balanceOf(cold), 5e18);
    }

    function test_rejects_stray_bnb() public {
        vm.prank(user);
        (bool ok,) = address(sw).call{value: 1 ether}("");
        assertFalse(ok, "only WBNB unwraps may send BNB");
    }

    function test_fee_recipient_change() public {
        address cold2 = makeAddr("eb.swap.cold2");
        vm.prank(owner);
        sw.setFeeRecipient(cold2);
        vm.prank(user);
        sw.buyV2(_p2(USDT, CAKE), 100e18, 1, _dl());
        assertEq(IERC20(USDT).balanceOf(cold2), 0.3e18);
        vm.prank(owner);
        vm.expectRevert(EarlyBirdSwap.ZeroAddress.selector);
        sw.setFeeRecipient(address(0));
    }
}
