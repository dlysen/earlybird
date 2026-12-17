// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {Test, console2} from "forge-std/Test.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {EarlyBirdExecutor} from "../src/EarlyBirdExecutor.sol";
import {LHSwap, InfPoolKey, IInfVault, IWBNB, IERC20Like} from "../src/LHSwap.sol";
import "./LHFixtures.sol";

/*
 * BSC-fork tests for the multi-user executor. Needs BSC_FORK_URL (contracts/test.sh reads it from .env).
 *   contracts/test.sh --match-contract EarlyBird -vv
 */

interface IV2FactoryE {
    function createPair(address a, address b) external returns (address);
}

interface IV2PairE {
    function mint(address to) external returns (uint256);
}

interface IV3FactoryE {
    function createPool(address a, address b, uint24 fee) external returns (address);
}

interface IV3PoolE {
    function initialize(uint160 sqrtPriceX96) external;
    function mint(address to, int24 lo, int24 hi, uint128 liquidity, bytes calldata data) external returns (uint256, uint256);
}

struct ModifyLiquidityParamsE {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface ICLManagerE {
    function initialize(InfPoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function modifyLiquidity(InfPoolKey memory key, ModifyLiquidityParamsE memory p, bytes calldata hookData)
        external
        returns (int256 delta, int256 feeDelta);
}

interface IERC20Full {
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
}

contract EarlyBirdExecutorForkTest is Test {
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    bytes32 constant V2_INIT_HASH = 0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5;
    address constant USDT_WBNB_V2 = 0x16b9a82891338f9bA80E2D6970FddA79D1eb0daE;
    address constant V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;
    address constant V3_DEPLOYER = 0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9;
    bytes32 constant V3_INIT_HASH = 0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2;
    address constant VAULT = 0x238a358808379702088667322f80aC48bAd5e6c4;
    address constant CL_MANAGER = 0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b;
    address constant CAKE = 0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82;
    address constant CAKE_V2_PAIR = 0x0eD7e52944161450477ee417DE9Cd3a859b14fD0;

    uint24 constant V3_FEE = 2500;
    int24 constant FULL = 887250;
    bytes32 constant INF_PARAMS = bytes32(uint256(50) << 16);

    uint256 constant POOL_BNB = 10 ether;
    uint256 constant POOL_USDT = 6_000e18;
    uint256 constant POOL_TOKENS = 1_000_000e18;
    uint256 constant MIN_USDT = 10e18;
    uint256 constant FEE = 0.0002 ether;
    uint256 constant MAX_FEE = 0.002 ether;
    uint256 constant DELAY = 2 days;
    uint256 constant VS = 1e6; // virtual shares per token on a first lot

    EarlyBirdExecutor ex;
    address owner = makeAddr("earlybird.owner");
    address operator = makeAddr("earlybird.operator");
    address keeper = makeAddr("earlybird.keeper");
    address builder = makeAddr("earlybird.builder");
    address[] users; // sorted ascending

    function setUp() public {
        string memory url = vm.envOr("BSC_FORK_URL", string(""));
        if (bytes(url).length == 0) {
            vm.skip(true, "BSC_FORK_URL not set");
            return;
        }
        uint256 blk = vm.envOr("BSC_FORK_BLOCK", uint256(0));
        if (blk == 0) vm.createSelectFork(url);
        else vm.createSelectFork(url, blk);

        ex = new EarlyBirdExecutor(
            owner, operator, keeper, USDT, MIN_USDT, MAX_FEE, FEE, DELAY,
            WBNB, V2_FACTORY, V2_INIT_HASH, V3_DEPLOYER, V3_INIT_HASH, VAULT, CL_MANAGER
        );
        assertEq(ex.USDT_WBNB_PAIR(), USDT_WBNB_V2, "canonical pair derived by CREATE2");

        address[3] memory u = [makeAddr("earlybird.user.a"), makeAddr("earlybird.user.b"), makeAddr("earlybird.user.c")];
        // sort
        for (uint256 i; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                if (u[j] < u[i]) (u[i], u[j]) = (u[j], u[i]);
            }
        }
        for (uint256 i; i < 3; ++i) {
            assertEq(u[i].code.length, 0, "users must be EOAs");
            users.push(u[i]);
        }
        assertEq(owner.code.length + operator.code.length + keeper.code.length + builder.code.length, 0, "actors are EOAs");

        vm.deal(address(this), 1_000 ether);
        IWBNB(WBNB).deposit{value: 500 ether}();
        deal(USDT, address(this), 1_000_000e18);
        vm.deal(operator, 10 ether);
    }

    receive() external payable {}

    // ======================================================================== helpers

    /// risk in bps, wallet USDT, gas deposit, approval
    function _join(address u, uint16 riskBps, uint256 usdt) internal {
        deal(USDT, u, usdt);
        vm.deal(u, 1 ether);
        vm.startPrank(u);
        IERC20Full(USDT).approve(address(ex), type(uint256).max);
        uint16 cap = uint16(3000 / riskBps); // riskBps x trades/day <= MAX_DAILY_RISK_BPS
        ex.configure(riskBps, cap < 10 ? cap : 10);
        (bool ok,) = address(ex).call{value: 0.01 ether}(""); // plain BNB send = gas deposit
        require(ok, "deposit");
        vm.stopPrank();
    }

    function _joinAll() internal {
        _join(users[0], 100, 100e18); // 1% of 100 = 1 USDT
        _join(users[1], 200, 500e18); // 2% of 500 = 10 USDT
        _join(users[2], 1000, 50e18); // 10% of 50 = 5 USDT
    }

    function _v2(FixToken t, address quote, uint256 quoteAmt) internal returns (LHSwap.Pool memory p) {
        address pair = IV2FactoryE(V2_FACTORY).createPair(address(t), quote);
        t.setAmm(pair, true);
        IERC20Full(quote).transfer(pair, quoteAmt);
        t.transfer(pair, POOL_TOKENS);
        IV2PairE(pair).mint(address(this));
        p.route = LHSwap.Route.V2;
        p.pool = pair;
    }

    function _v3(FixToken t) internal returns (LHSwap.Pool memory p) {
        return _v3amt(t, POOL_TOKENS);
    }

    function _v3amt(FixToken t, uint256 poolTokens) internal returns (LHSwap.Pool memory p) {
        address pool = IV3FactoryE(V3_FACTORY).createPool(address(t), WBNB, V3_FEE);
        t.setAmm(pool, true);
        bool tokenIs0 = address(t) < WBNB;
        (uint256 a0, uint256 a1) = tokenIs0 ? (poolTokens, POOL_BNB) : (POOL_BNB, poolTokens);
        IV3PoolE(pool).initialize(_sqrtP(a0, a1));
        IV3PoolE(pool).mint(address(this), -FULL, FULL, _liq(a0, a1), abi.encode(address(t)));
        p.route = LHSwap.Route.V3;
        p.pool = pool;
        p.fee = V3_FEE;
    }

    function pancakeV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata data) external {
        address t = abi.decode(data, (address));
        (address t0, address t1) = t < WBNB ? (t, WBNB) : (WBNB, t);
        if (owed0 != 0) IERC20Like(t0).transfer(msg.sender, owed0);
        if (owed1 != 0) IERC20Like(t1).transfer(msg.sender, owed1);
    }

    function _inf(FixToken t, address hooks, uint24 fee) internal returns (LHSwap.Pool memory p) {
        t.setAmm(VAULT, true);
        InfPoolKey memory key = InfPoolKey(address(0), address(t), hooks, CL_MANAGER, fee, INF_PARAMS);
        ICLManagerE(CL_MANAGER).initialize(key, _sqrtP(POOL_BNB, POOL_TOKENS));
        IInfVault(VAULT).lock(abi.encode(key, _liq(POOL_BNB, POOL_TOKENS)));
        p.route = LHSwap.Route.INF_CL;
        p.fee = fee;
        p.hooks = hooks;
        p.parameters = INF_PARAMS;
    }

    function lockAcquired(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == VAULT, "vault only");
        (InfPoolKey memory key, uint128 liq) = abi.decode(data, (InfPoolKey, uint128));
        (int256 delta,) = ICLManagerE(CL_MANAGER).modifyLiquidity(key, ModifyLiquidityParamsE(-FULL, FULL, int256(uint256(liq)), 0), "");
        uint256 owe0 = uint256(int256(-int128(delta >> 128)));
        uint256 owe1 = uint256(int256(-int128(delta)));
        IInfVault(VAULT).settle{value: owe0}();
        IInfVault(VAULT).sync(key.currency1);
        IERC20Like(key.currency1).transfer(VAULT, owe1);
        IInfVault(VAULT).settle();
        return "";
    }

    function _sqrtP(uint256 a0, uint256 a1) internal pure returns (uint160) {
        return uint160(Math.sqrt(Math.mulDiv(a1, 1 << 192, a0)));
    }

    function _liq(uint256 a0, uint256 a1) internal pure returns (uint128) {
        return uint128((Math.sqrt(a0 * a1) * 99) / 100);
    }

    function _bp(LHSwap.Pool memory pool, address token, address quote) internal pure returns (EarlyBirdExecutor.BuyParams memory p) {
        p.pool = pool;
        p.token = token;
        p.quote = quote;
        p.minTokensPerUsdt = 1;
        p.testSellBps = 1000;
        p.maxBuyTaxBps = 1000;
        p.maxSellTaxBps = 1000;
        p.maxRoundTripBps = 1500;
    }

    function _buy(EarlyBirdExecutor.BuyParams memory p) internal returns (uint256 lotId, uint256 gasUsed) {
        vm.prank(operator);
        uint256 g = gasleft();
        lotId = ex.buyFor{value: p.tip}(p, users);
        gasUsed = g - gasleft();
    }

    function _usdt(address a) internal view returns (uint256) {
        return IERC20Full(USDT).balanceOf(a);
    }

    function _assertEmpty() internal view {
        assertEq(_usdt(address(ex)), 0, "no USDT held");
        assertEq(IERC20Full(WBNB).balanceOf(address(ex)), 0, "no WBNB held");
        assertEq(address(ex).balance, 0, "no BNB held");
    }

    function _shares(uint256 lotId) internal view returns (address[] memory us, uint256[] memory sh, uint256 open) {
        (,,, us, sh, open) = ex.lot(lotId);
    }

    // ======================================================================== gas credit

    function test_gasDeposit_creditedAndForwarded() public {
        address u = users[0];
        vm.deal(u, 1 ether);
        uint256 opBefore = operator.balance;
        vm.prank(u);
        (bool ok,) = address(ex).call{value: 0.01 ether}("");
        assertTrue(ok);
        vm.prank(u);
        ex.depositGas{value: 0.002 ether}();
        (,,,,,, uint128 credit,) = ex.accounts(u);
        assertEq(credit, 0.012 ether);
        assertEq(operator.balance - opBefore, 0.012 ether, "forwarded to the executor wallet");
        assertEq(address(ex).balance, 0);
        assertEq(ex.tradesLeft(u), 60, "0.012 / 0.0002");
    }

    function test_refundGas_byOperatorOnly() public {
        _join(users[0], 100, 100e18);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.refundGas{value: 0.001 ether}(users[0]);
        uint256 before = users[0].balance;
        vm.prank(operator);
        ex.refundGas{value: 0.004 ether}(users[0]);
        assertEq(users[0].balance - before, 0.004 ether);
        (,,,,,, uint128 credit,) = ex.accounts(users[0]);
        assertEq(credit, 0.006 ether);
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadValue.selector);
        ex.refundGas{value: 0.007 ether}(users[0]);
    }

    function test_fee_capped() public {
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.FeeTooHigh.selector);
        ex.setFeePerTrade(MAX_FEE + 1);
        vm.prank(operator);
        vm.expectRevert();
        ex.setFeePerTrade(1);
    }

    function test_risk_bounds() public {
        vm.startPrank(users[0]);
        vm.expectRevert(EarlyBirdExecutor.BadRisk.selector);
        ex.configure(9, 10);
        vm.expectRevert(EarlyBirdExecutor.BadRisk.selector);
        ex.configure(1001, 10);
        vm.expectRevert(EarlyBirdExecutor.BadRisk.selector);
        ex.configure(100, 0); // a trade cap is required: never unlimited
        vm.expectRevert(EarlyBirdExecutor.BadRisk.selector);
        ex.configure(100, 51);
        vm.expectRevert(EarlyBirdExecutor.BadRisk.selector);
        ex.configure(1000, 4); // 10% x 4 = 40% a day > 30% cap (re-audit N-3)
        ex.configure(1000, 3);
        ex.configure(60, 50);
        vm.stopPrank();
    }

    /// re-audit N-1: a token with an absurd supply (kept > 1e35 raw) must still sell and exit.
    function test_n1_hugeSupplyToken_roundTrip() public {
        _joinAll();
        HugeToken t = new HugeToken();
        (uint256 lotId,) = _buy(_bp(_v3amt(t, 1e45), address(t), WBNB));
        (,, uint256 open) = _shares(lotId);
        assertGt(t.balanceOf(address(ex)), 1e36, "kept is past the old overflow point");
        assertGt(ex.tokensOf(lotId, 0), 0, "tokensOf does not overflow");
        vm.prank(users[0]);
        ex.exitMine(lotId, 0, 1);
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        assertGt(open, 0);
        _assertEmpty();
    }

    /// re-audit N-7 / N-4: ownership can't move to the operator; a queued pool can be cancelled.
    function test_n7_ownerNeverOperator_andCancelPool() public {
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.transferOwnership(operator);
        address o2 = makeAddr("o2");
        vm.prank(owner);
        ex.transferOwnership(o2);
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.proposeRoles(o2, address(0)); // pending owner can't be queued as operator
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NothingPending.selector);
        ex.cancelLotPool(1);
    }

    // ======================================================================== buys

    function test_v2_buy_threeUsers_pullsRiskShare_andAllocates() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        uint256[3] memory before = [_usdt(users[0]), _usdt(users[1]), _usdt(users[2])];
        (uint256 lotId, uint256 gasUsed) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        console2.log("gas buyFor V2, 3 users, USDT->WBNB->token + test-sell:", gasUsed);

        // each paid its risk share, minus its pro-rata test-sell refund (~10%)
        uint256[3] memory want = [uint256(1e18), 10e18, 5e18];
        for (uint256 i; i < 3; ++i) {
            uint256 spent = before[i] - _usdt(users[i]);
            assertLt(spent, want[i], "refund came back");
            assertGt(spent, (want[i] * 85) / 100, "about 90% stays invested");
            (,,,,,, uint128 credit, uint64 trades) = ex.accounts(users[i]);
            assertEq(credit, 0.01 ether - FEE, "one trade charged");
            assertEq(trades, 1);
        }
        (address[] memory us, uint256[] memory sh, uint256 open) = _shares(lotId);
        assertEq(us.length, 3);
        assertEq(sh[0] + sh[1] + sh[2], open);
        assertEq(open, ex.totalShares(address(t)));
        assertEq(t.balanceOf(address(ex)) * VS, open, "first lot: shares = tokens x virtual offset");
        assertApproxEqRel(sh[1], sh[0] * 10, 1e15, "shares follow USDT in");
        assertApproxEqRel(sh[2], sh[0] * 5, 1e15);
        _assertEmpty();
    }

    function test_buy_skipsIneligible_andFillsTheRest() public {
        _join(users[0], 100, 100e18);
        _join(users[1], 200, 9e18); // below the 10 USDT floor
        _join(users[2], 1000, 50e18);
        vm.prank(users[2]);
        IERC20Full(USDT).approve(address(ex), 0); // revoked
        FixToken t = new FixToken("OK");
        LHSwap.Pool memory pool = _v2(t, WBNB, POOL_BNB);

        vm.expectEmit(true, true, false, true, address(ex));
        emit EarlyBirdExecutor.Skipped(1, users[1], 3);
        vm.expectEmit(true, true, false, true, address(ex));
        emit EarlyBirdExecutor.Skipped(1, users[2], 4);
        (uint256 lotId,) = _buy(_bp(pool, address(t), WBNB));

        (address[] memory us,,) = _shares(lotId);
        assertEq(us.length, 1);
        assertEq(us[0], users[0]);
        assertEq(_usdt(users[1]), 9e18, "skipped user untouched");
        assertEq(_usdt(users[2]), 50e18);
        (,,,,,, uint128 credit,) = ex.accounts(users[1]);
        assertEq(credit, 0.01 ether, "skipped user not charged");
    }

    function test_buy_skipsNoGas_inactive_dailyCap() public {
        _joinAll();
        vm.prank(users[0]);
        ex.setActive(false);
        vm.prank(owner);
        ex.setFeePerTrade(MAX_FEE); // users[1] tops up below the fee
        vm.prank(users[2]);
        ex.configure(1000, 1); // max 1 trade a day
        // drain users[1] gas credit below the fee
        vm.prank(operator);
        ex.refundGas{value: 0.0095 ether}(users[1]);

        FixToken t = new FixToken("OK");
        LHSwap.Pool memory pool = _v2(t, WBNB, POOL_BNB);
        (uint256 lot1,) = _buy(_bp(pool, address(t), WBNB));
        (address[] memory us,,) = _shares(lot1);
        assertEq(us.length, 1);
        assertEq(us[0], users[2]);
        (uint256 amt, uint8 skip) = ex.nextTradeSize(users[2]);
        assertEq(amt, 0);
        assertEq(skip, 7, "too soon after the last buy");
        vm.warp(block.timestamp + 31);
        (amt, skip) = ex.nextTradeSize(users[2]);
        assertEq(skip, 5, "daily cap");

        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.NoBuyers.selector);
        ex.buyFor(_bp(pool, address(t), WBNB), users);

        vm.warp(block.timestamp + 1 days);
        (amt, skip) = ex.nextTradeSize(users[2]);
        assertEq(skip, 0, "cap resets the next day");
        assertGt(amt, 0);
    }

    function test_buy_rejectsUnsortedOrDuplicateUsers() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        address[] memory dup = new address[](2);
        dup[0] = users[0];
        dup[1] = users[0];
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadUsers.selector);
        ex.buyFor(p, dup);
        address[] memory rev = new address[](2);
        rev[0] = users[1];
        rev[1] = users[0];
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadUsers.selector);
        ex.buyFor(p, rev);
    }

    function test_buy_onlyOperator_andNotPaused() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.buyFor(p, users);
        vm.prank(users[0]);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.buyFor(p, users);
        vm.prank(owner);
        ex.setPaused(true);
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.IsPaused.selector);
        ex.buyFor(p, users);
    }

    function test_buy_rejectsQuoteAsPositionToken() public {
        _joinAll();
        LHSwap.Pool memory pool;
        pool.pool = USDT_WBNB_V2;
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadAsset.selector);
        ex.buyFor(_bp(pool, USDT, WBNB), users);
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadAsset.selector);
        ex.buyFor(_bp(pool, WBNB, USDT), users);
    }

    function test_buy_minTokensPerUsdt_enforced() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        p.minTokensPerUsdt = 1_000_000e18; // impossible price
        vm.prank(operator);
        vm.expectPartialRevert(EarlyBirdExecutor.MinOut.selector);
        ex.buyFor(p, users);
        assertEq(_usdt(users[0]), 100e18, "reverted: nothing pulled");
    }

    function test_buy_tip_paidToBuilder() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_inf(t, address(0), 2500), address(t), address(0));
        p.builder = builder;
        p.tip = 0.001 ether;
        _buy(p);
        assertEq(builder.balance, 0.001 ether);
        _assertEmpty();
    }

    function test_usdtQuoted_v2_buy_andSell() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId, uint256 gasUsed) = _buy(_bp(_v2(t, USDT, POOL_USDT), address(t), USDT));
        console2.log("gas buyFor V2 USDT-quoted, 3 users:", gasUsed);
        _assertEmpty();
        uint256 b = _usdt(users[1]);
        vm.prank(operator);
        uint256 out = ex.sellLot(lotId, 10_000, 1);
        assertGt(_usdt(users[1]) - b, 0);
        assertGt(out, 0);
        _assertEmpty();
        assertEq(ex.totalShares(address(t)), 0);
    }

    function test_v3_buy_andSell() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId, uint256 gasUsed) = _buy(_bp(_v3(t), address(t), WBNB));
        console2.log("gas buyFor V3, 3 users:", gasUsed);
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        _assertEmpty();
    }

    function test_infinity_nativeQuote_buy_andSell() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId, uint256 gasUsed) = _buy(_bp(_inf(t, address(0), 2500), address(t), address(0)));
        console2.log("gas buyFor Infinity CL native, 3 users:", gasUsed);
        _assertEmpty();
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        _assertEmpty();
    }

    function test_real_cake_roundTrip_losesOnlyFees() public {
        _joinAll();
        LHSwap.Pool memory pool;
        pool.route = LHSwap.Route.V2;
        pool.pool = CAKE_V2_PAIR;
        EarlyBirdExecutor.BuyParams memory p = _bp(pool, CAKE, WBNB);
        p.maxRoundTripBps = 150;
        p.maxSellTaxBps = 10;
        uint256 b = _usdt(users[1]);
        (uint256 lotId,) = _buy(p);
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        uint256 lost = b - _usdt(users[1]);
        assertLt(lost, (10e18 * 120) / 10_000, "4 hops x 0.25% + impact < 1.2%");
        _assertEmpty();
    }

    // ======================================================================== honeypots revert, nobody pays

    function _expectHoneypotRevert(FixToken t) internal {
        _joinAll();
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        vm.prank(operator);
        try ex.buyFor(p, users) {
            revert("buyFor should have reverted");
        } catch {}
        assertEq(_usdt(users[0]), 100e18, "nothing pulled");
        assertEq(_usdt(users[1]), 500e18);
        (,,,,,, uint128 credit,) = ex.accounts(users[0]);
        assertEq(credit, 0.01 ether, "no fee charged");
        assertEq(ex.lotCount(), 0);
    }

    function test_hp_sellTax99_reverts() public {
        _expectHoneypotRevert(new TaxToken(0, 9900));
    }

    function test_hp_buyTax_reverts() public {
        _expectHoneypotRevert(new TaxToken(5000, 0));
    }

    function test_hp_blacklistOnBuy_reverts() public {
        _expectHoneypotRevert(new BlacklistOnBuyToken());
    }

    function test_hp_maxTx_reverts() public {
        _expectHoneypotRevert(new MaxTxToken());
    }

    function test_hp_transferBlocked_reverts() public {
        _expectHoneypotRevert(new TransferBlockedToken());
    }

    function test_hp_infinityRevertHook_reverts() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        RevertOnSellHook hook = new RevertOnSellHook();
        bytes32 params = INF_PARAMS | bytes32(uint256(hook.BITMAP()));
        t.setAmm(VAULT, true);
        InfPoolKey memory key = InfPoolKey(address(0), address(t), address(hook), CL_MANAGER, 2500, params);
        ICLManagerE(CL_MANAGER).initialize(key, _sqrtP(POOL_BNB, POOL_TOKENS));
        IInfVault(VAULT).lock(abi.encode(key, _liq(POOL_BNB, POOL_TOKENS)));
        LHSwap.Pool memory pool;
        pool.route = LHSwap.Route.INF_CL;
        pool.fee = 2500;
        pool.hooks = address(hook);
        pool.parameters = params;
        vm.prank(operator);
        try ex.buyFor(_bp(pool, address(t), address(0)), users) {
            revert("should revert");
        } catch {}
        assertEq(_usdt(users[0]), 100e18);
    }

    function test_testSellRequired_everyRoute() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        p.testSellBps = 0;
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadGuard.selector);
        ex.buyFor(p, users); // test-sell is required on every route, V2 included
    }

    // ======================================================================== sells

    function test_sellLot_ladder_paysProRata() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        uint256[3] memory b = [_usdt(users[0]), _usdt(users[1]), _usdt(users[2])];

        vm.prank(operator);
        uint256 out = ex.sellLot(lotId, 5000, 1); // TP1: half
        uint256[3] memory got = [_usdt(users[0]) - b[0], _usdt(users[1]) - b[1], _usdt(users[2]) - b[2]];
        assertApproxEqAbs(got[0] + got[1] + got[2], out, 0);
        assertApproxEqRel(got[1], got[0] * 10, 1e15, "paid by share");
        assertApproxEqRel(got[2], got[0] * 5, 1e15);
        (, uint256[] memory sh, uint256 open) = _shares(lotId);
        assertEq(open, sh[0] + sh[1] + sh[2]);
        _assertEmpty();

        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1); // the rest
        (, sh, open) = _shares(lotId);
        assertEq(open, 0);
        assertEq(t.balanceOf(address(ex)), 0);
        assertEq(ex.totalShares(address(t)), 0);
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadLot.selector);
        ex.sellLot(lotId, 10_000, 1);
        _assertEmpty();
    }

    function test_sellLot_minUsdtOut_enforced() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        vm.prank(operator);
        vm.expectPartialRevert(EarlyBirdExecutor.MinOut.selector);
        ex.sellLot(lotId, 10_000, 1_000e18);
    }

    function test_sellLot_keeperEmergency_strangerRefused() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        vm.prank(users[0]);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.sellLot(lotId, 10_000, 1);
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.sellLot(lotId, 10_000, 1);
        vm.prank(keeper);
        ex.sellLot(lotId, 10_000, 1);
        _assertEmpty();
    }

    function test_exitMine_ownShareOnly_worksWhilePaused() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        vm.prank(owner);
        ex.setPaused(true);

        vm.prank(users[0]);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.exitMine(lotId, 1, 0); // not their slot

        (, uint256[] memory before,) = _shares(lotId);
        uint256 b = _usdt(users[1]);
        vm.prank(users[1]);
        uint256 out = ex.exitMine(lotId, 1, 1);
        assertEq(_usdt(users[1]) - b, out);
        (, uint256[] memory sh, uint256 open) = _shares(lotId);
        assertEq(sh[1], 0);
        assertEq(sh[0], before[0], "others untouched");
        assertEq(sh[2], before[2]);
        assertEq(open, sh[0] + sh[2]);
        vm.prank(users[1]);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.exitMine(lotId, 1, 0); // already out
        _assertEmpty();
    }

    function test_twoLots_sameToken_shareFairly() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        LHSwap.Pool memory pool = _v2(t, WBNB, POOL_BNB);
        (uint256 lot1,) = _buy(_bp(pool, address(t), WBNB));
        // price moves up before the second lot (someone buys)
        IERC20Full(WBNB).transfer(pool.pool, 5 ether);
        (uint112 r0, uint112 r1,) = IV2PairE2(pool.pool).getReserves();
        bool tIs0 = address(t) < WBNB;
        uint256 out = tIs0 ? (5 ether * 9975 * uint256(r0)) / (uint256(r1) * 10000 + 5 ether * 9975) : (5 ether * 9975 * uint256(r1)) / (uint256(r0) * 10000 + 5 ether * 9975);
        IV2PairE2(pool.pool).swap(tIs0 ? out : 0, tIs0 ? 0 : out, address(this), "");

        uint256 tokens1 = t.balanceOf(address(ex));
        vm.warp(block.timestamp + 31);
        (uint256 lot2,) = _buy(_bp(pool, address(t), WBNB));
        uint256 tokens2 = t.balanceOf(address(ex)) - tokens1;
        assertLt(tokens2, tokens1, "second lot bought at a higher price");
        (,, uint256 open1) = _shares(lot1);
        (,, uint256 open2) = _shares(lot2);
        assertApproxEqRel(open2 * tokens1, open1 * tokens2, 1e12, "shares track tokens, not lot order");

        // lot1 fully exits with exactly its tokens
        uint256 held = t.balanceOf(address(ex));
        vm.prank(operator);
        ex.sellLot(lot1, 10_000, 1);
        assertApproxEqRel(held - t.balanceOf(address(ex)), tokens1, 1e9, "lot1 takes its own tokens");
        vm.prank(operator);
        ex.sellLot(lot2, 10_000, 1);
        assertEq(t.balanceOf(address(ex)), 0);
        _assertEmpty();
    }

    function test_lotPool_timelocked_ownerOnly_noInfinity() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        LHSwap.Pool memory pool = _v2(t, WBNB, POOL_BNB);
        (uint256 lotId,) = _buy(_bp(pool, address(t), WBNB));
        LHSwap.Pool memory usdtPool = _v2(t, USDT, POOL_USDT);
        vm.prank(operator);
        vm.expectRevert();
        ex.proposeLotPool(lotId, usdtPool, USDT);
        LHSwap.Pool memory inf;
        inf.route = LHSwap.Route.INF_CL;
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.BadAsset.selector);
        ex.proposeLotPool(lotId, inf, address(0));
        vm.prank(owner);
        ex.proposeLotPool(lotId, usdtPool, USDT);
        vm.prank(owner);
        vm.expectPartialRevert(EarlyBirdExecutor.NotReady.selector);
        ex.applyLotPool(lotId);
        vm.warp(block.timestamp + DELAY);
        vm.prank(owner);
        ex.applyLotPool(lotId);
        (, address q,,,,) = ex.lot(lotId);
        assertEq(q, USDT);
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        _assertEmpty();
    }

    function test_noWithdrawPath_forOwner() public {
        // the ABI has no withdraw / sweep / rescue: owner powers are operator, keeper, fee, pause, re-point
        (bool ok,) = address(ex).call(abi.encodeWithSignature("withdraw(address,uint256)", USDT, 1));
        assertFalse(ok);
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.renounceOwnership();
    }

    function test_gas_tenUsers() public {
        address[] memory many = new address[](10);
        for (uint256 i; i < 10; ++i) many[i] = address(uint160(0x10000 + i));
        for (uint256 i; i < 10; ++i) _join(many[i], 100, 100e18);
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        vm.prank(operator);
        uint256 g = gasleft();
        uint256 lotId = ex.buyFor(p, many);
        console2.log("gas buyFor V2, 10 users:", g - gasleft());
        vm.prank(operator);
        g = gasleft();
        ex.sellLot(lotId, 10_000, 1);
        console2.log("gas sellLot V2, 10 users:", g - gasleft());
    }

    // ======================================================================== audit fixes

    /// C-1: a compromised operator cannot hit a user twice in a row, nor past the user's own window cap.
    function test_c1_repeatedBuys_rateLimited() public {
        _joinAll();
        vm.prank(users[1]);
        ex.configure(200, 2); // at most 2 trades per 24 h
        FixToken t = new FixToken("RUG");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        uint256 t0 = block.timestamp;
        _buy(p);
        uint256 afterFirst = _usdt(users[1]);
        // same block, again and again: nobody is eligible
        for (uint256 i; i < 5; ++i) {
            vm.prank(operator);
            vm.expectRevert(EarlyBirdExecutor.NoBuyers.selector);
            ex.buyFor(p, users);
        }
        assertEq(_usdt(users[1]), afterFirst, "no second pull in the same block");
        vm.warp(t0 + 31);
        _buy(p); // second trade of the window
        uint256 afterSecond = _usdt(users[1]);
        vm.warp(t0 + 62);
        _buy(p); // users[0] and users[2] still have room; users[1] is capped
        assertEq(_usdt(users[1]), afterSecond, "window cap holds");
        (, uint8 skip) = ex.nextTradeSize(users[1]);
        assertEq(skip, 5);
        vm.warp(t0 + 1 days);
        (, skip) = ex.nextTradeSize(users[1]);
        assertEq(skip, 0, "a new window opens");
    }

    function test_c1_guardFloors_cannotBeLowered() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory base = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        EarlyBirdExecutor.BuyParams memory p = base;
        p.minTokensPerUsdt = 0;
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadGuard.selector);
        ex.buyFor(p, users);
        p = _bp(base.pool, address(t), WBNB);
        p.maxSellTaxBps = 10_000;
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadGuard.selector);
        ex.buyFor(p, users);
        p = _bp(base.pool, address(t), WBNB);
        p.maxRoundTripBps = 10_000;
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadGuard.selector);
        ex.buyFor(p, users);
        p = _bp(base.pool, address(t), WBNB);
        p.testSellBps = 5001;
        vm.prank(operator);
        vm.expectRevert(EarlyBirdExecutor.BadGuard.selector);
        ex.buyFor(p, users);
    }

    /// I-1: a pull never takes the wallet below the 10 USDT floor.
    function test_walletFloor_neverBreached() public {
        _join(users[0], 1000, 10.5e18); // 10% would be 1.05, only 0.5 above the floor
        _join(users[1], 1000, 10e18); // exactly the floor: skipped
        _join(users[2], 100, 100e18);
        (uint256 amt, uint8 skip) = ex.nextTradeSize(users[0]);
        assertEq(amt, 0.5e18);
        assertEq(skip, 0);
        (, skip) = ex.nextTradeSize(users[1]);
        assertEq(skip, 3);
        FixToken t = new FixToken("OK");
        _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        assertGe(_usdt(users[0]), MIN_USDT, "floor kept");
        assertEq(_usdt(users[1]), 10e18);
    }

    /// H-1: operator / keeper changes wait ADMIN_DELAY; removing the keeper is instant.
    function test_h1_roles_timelocked() public {
        address newOp = makeAddr("earlybird.newop");
        vm.prank(owner);
        ex.proposeRoles(newOp, keeper);
        vm.prank(owner);
        vm.expectPartialRevert(EarlyBirdExecutor.NotReady.selector);
        ex.applyRoles();
        assertEq(ex.operator(), operator, "old operator until the delay passes");
        vm.warp(block.timestamp + DELAY);
        vm.prank(owner);
        ex.applyRoles();
        assertEq(ex.operator(), newOp);
        vm.prank(owner);
        ex.revokeKeeper();
        assertEq(ex.keeper(), address(0));
        vm.prank(owner);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.proposeRoles(owner, address(0)); // owner can never be the operator
        vm.prank(operator);
        vm.expectRevert();
        ex.proposeRoles(operator, address(0));
    }

    /// H-1: a user can always leave on a V2 pair of their choice, whatever the lot's pool.
    function test_h1_exitMineVia_userChosenPair() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        LHSwap.Pool memory usdtPool = _v2(t, USDT, POOL_USDT);
        uint256 b = _usdt(users[2]);
        vm.prank(users[2]);
        uint256 out = ex.exitMineVia(lotId, 2, 1, usdtPool.pool, USDT);
        assertEq(_usdt(users[2]) - b, out);
        assertGt(out, 0);
        // a fake pair is refused by the CREATE2 check
        vm.prank(users[1]);
        vm.expectRevert(LHSwap.BadPool.selector);
        ex.exitMineVia(lotId, 1, 1, address(0xBEEF), USDT);
        _assertEmpty();
    }

    function test_abandon_burnsOwnSharesOnly() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        (, uint256[] memory sh,) = _shares(lotId);
        uint256 ts = ex.totalShares(address(t));
        vm.prank(users[0]);
        vm.expectRevert(EarlyBirdExecutor.NotAllowed.selector);
        ex.abandon(lotId, 1);
        vm.prank(users[0]);
        ex.abandon(lotId, 0);
        assertEq(ex.totalShares(address(t)), ts - sh[0]);
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        assertEq(t.balanceOf(address(ex)), 0, "remaining holders took everything");
    }

    /// L-1: a holder whose transfer fails does not block everyone's exit; they claim later.
    function test_l1_failedPayout_becomesClaimable() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        (uint256 lotId,) = _buy(_bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB));
        vm.mockCallRevert(USDT, abi.encodeWithSelector(IERC20Full.transfer.selector, users[1]), "blocked");
        uint256 b0 = _usdt(users[0]);
        vm.prank(operator);
        ex.sellLot(lotId, 10_000, 1);
        vm.clearMockedCalls();
        assertGt(_usdt(users[0]), b0, "others paid");
        uint256 owed = ex.claimable(users[1]);
        assertGt(owed, 0);
        assertEq(_usdt(address(ex)), owed, "only the claimable is held");
        uint256 b1 = _usdt(users[1]);
        vm.prank(users[1]);
        ex.claim();
        assertEq(_usdt(users[1]) - b1, owed);
        _assertEmpty();
    }

    /// M-2: re-buys of a taxed token mint on what really arrived; lot 1 keeps its tokens.
    function test_m2_taxedToken_twoLots_fair() public {
        _joinAll();
        TaxToken t = new TaxToken(300, 300);
        LHSwap.Pool memory pool = _v2(t, WBNB, POOL_BNB);
        (uint256 lot1,) = _buy(_bp(pool, address(t), WBNB));
        uint256 tokens1 = t.balanceOf(address(ex));
        vm.warp(block.timestamp + 31);
        (uint256 lot2,) = _buy(_bp(pool, address(t), WBNB));
        uint256 tokens2 = t.balanceOf(address(ex)) - tokens1;
        (,, uint256 o1) = _shares(lot1);
        (,, uint256 o2) = _shares(lot2);
        assertApproxEqRel(o2 * tokens1, o1 * tokens2, 1e12, "shares track real balance change");
        uint256 held = t.balanceOf(address(ex));
        vm.prank(operator);
        ex.sellLot(lot1, 10_000, 1);
        assertApproxEqRel(held - t.balanceOf(address(ex)), tokens1, 1e9);
        vm.prank(operator);
        ex.sellLot(lot2, 10_000, 1);
        assertEq(t.balanceOf(address(ex)), 0);
    }

    /// M-3: a donation before a re-buy cannot steal from the new lot (virtual shares).
    function test_m3_donation_cannotInflate() public {
        _joinAll();
        FixToken t = new FixToken("OK");
        LHSwap.Pool memory pool = _v2(t, WBNB, POOL_BNB);
        (uint256 lot1,) = _buy(_bp(pool, address(t), WBNB));
        // ladder lot1 down to a sliver of shares
        for (uint256 i; i < 6; ++i) {
            vm.prank(operator);
            ex.sellLot(lot1, 9_900, 0);
        }
        uint256 donation = 1_000e18;
        t.transfer(address(ex), donation); // attacker gift right before the next buy
        uint256 before = t.balanceOf(address(ex));
        vm.warp(block.timestamp + 31);
        (uint256 lot2,) = _buy(_bp(pool, address(t), WBNB));
        uint256 bought = t.balanceOf(address(ex)) - before;
        (,, uint256 o2) = _shares(lot2);
        uint256 lot2Worth = (o2 * (t.balanceOf(address(ex)) + 1)) / (ex.totalShares(address(t)) + VS);
        assertGe(lot2Worth, (bought * 99) / 100, "new lot keeps >= 99% of what it bought");
    }

    function test_gas_fortyUsers() public {
        address[] memory many = new address[](40);
        for (uint256 i; i < 40; ++i) many[i] = address(uint160(0x20000 + i));
        for (uint256 i; i < 40; ++i) _join(many[i], 100, 100e18);
        FixToken t = new FixToken("OK");
        EarlyBirdExecutor.BuyParams memory p = _bp(_v2(t, WBNB, POOL_BNB), address(t), WBNB);
        vm.prank(operator);
        uint256 g = gasleft();
        uint256 lotId = ex.buyFor(p, many);
        console2.log("gas buyFor V2, 40 users:", g - gasleft());
        vm.prank(operator);
        g = gasleft();
        ex.sellLot(lotId, 10_000, 1);
        console2.log("gas sellLot V2, 40 users:", g - gasleft());
    }
}

interface IV2PairE2 {
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 a0, uint256 a1, address to, bytes calldata data) external;
}
