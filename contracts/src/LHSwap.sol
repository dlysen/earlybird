// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

/*
 * LHSwap — shared swap routing for LHExecutor (live) and LHProbe (simulation only).
 *
 * Routes: PancakeSwap V2 (direct pair swap, no router), V3 (pool swap + callback), Infinity CL
 * (Vault lock → CLPoolManager.swap → settle/take). Every amount that matters is measured as a
 * balance delta, so fee-on-transfer tokens are handled and return values are never trusted.
 *
 * Pool authenticity: V2 pairs and V3 pools are recomputed with CREATE2 from immutables and must
 * match the caller-supplied address, so a fake "pool" can never receive our funds. Infinity pools
 * are addressed by PoolKey against the immutable CLPoolManager; their hooks are untrusted and are
 * judged by the test-sell / round-trip checks instead.
 *
 * Written from the PancakeSwap docs and pancakeswap/infinity-core interfaces (see docs/addresses.md).
 */

interface IERC20Like {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

interface IWBNB {
    function deposit() external payable;
    function withdraw(uint256) external;
}

interface IV2Pair {
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/// @dev Infinity PoolKey with Currency / IHooks / IPoolManager flattened to address (same ABI).
struct InfPoolKey {
    address currency0;
    address currency1;
    address hooks;
    address poolManager;
    uint24 fee;
    bytes32 parameters;
}

struct InfSwapParams {
    bool zeroForOne;
    int256 amountSpecified; // negative = exact input
    uint160 sqrtPriceLimitX96;
}

interface IInfVault {
    function lock(bytes calldata data) external returns (bytes memory);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

interface IInfCLPoolManager {
    function swap(InfPoolKey memory key, InfSwapParams memory params, bytes calldata hookData) external returns (int256 delta);
}

abstract contract LHSwap {
    enum Route {
        V2,
        V3,
        INF_CL
    }

    /// @notice A pool between `token` and `quote`. Unused fields are zero.
    struct Pool {
        Route route;
        address pool; // V2 pair or V3 pool (checked by CREATE2); ignored for Infinity
        uint24 fee; // V3 fee tier, or the Infinity key fee (may carry the dynamic-fee flag)
        address hooks; // Infinity only
        bytes32 parameters; // Infinity only (hook bitmap + tick spacing)
    }

    /// @dev Result of one swap. `quoted` is what the pool said it sent, `received` what arrived,
    ///      `ideal` what a tax-free input would have earned (V2 only; = quoted elsewhere).
    struct SwapOut {
        uint256 quoted;
        uint256 received;
        uint256 ideal;
    }

    error BadPool();
    error TransferFailed(address token);
    error ZeroOut();
    error BadCallback();
    error Overpay();

    address internal constant NATIVE = address(0);
    uint160 internal constant MIN_SQRT_RATIO_PLUS_1 = 4295128740;
    uint160 internal constant MAX_SQRT_RATIO_MINUS_1 = 1461446703485210103287273052203988822378723970341;

    address public immutable WBNB;
    address public immutable V2_FACTORY;
    bytes32 public immutable V2_INIT_HASH;
    address public immutable V3_DEPLOYER;
    bytes32 public immutable V3_INIT_HASH;
    address public immutable INF_VAULT;
    address public immutable INF_CL_MANAGER;

    // transient: the V3 pool we are currently swapping on (callback authentication)
    bytes32 private constant _V3_POOL_SLOT = keccak256("lh.v3.pool");

    constructor(
        address wbnb,
        address v2Factory,
        bytes32 v2InitHash,
        address v3Deployer,
        bytes32 v3InitHash,
        address infVault,
        address infClManager
    ) {
        WBNB = wbnb;
        V2_FACTORY = v2Factory;
        V2_INIT_HASH = v2InitHash;
        V3_DEPLOYER = v3Deployer;
        V3_INIT_HASH = v3InitHash;
        INF_VAULT = infVault;
        INF_CL_MANAGER = infClManager;
    }

    // ------------------------------------------------------------------ routing

    /// @dev Swap exactly `amountIn` of `tokenIn` (held by this contract) for `tokenOut`, delivered here.
    function _swap(Pool memory p, address tokenIn, address tokenOut, uint256 amountIn) internal returns (SwapOut memory o) {
        uint256 before = _balance(tokenOut);
        if (p.route == Route.V2) {
            (o.quoted, o.ideal) = _swapV2(p.pool, tokenIn, tokenOut, amountIn);
        } else if (p.route == Route.V3) {
            o.quoted = _swapV3(p, tokenIn, tokenOut, amountIn);
            o.ideal = o.quoted;
        } else {
            o.quoted = _swapInf(p, tokenIn, tokenOut, amountIn);
            o.ideal = o.quoted;
        }
        o.received = _balance(tokenOut) - before;
        if (o.received == 0) revert ZeroOut();
    }

    function _swapV2(address pair, address tokenIn, address tokenOut, uint256 amountIn)
        private
        returns (uint256 out, uint256 ideal)
    {
        (address t0, address t1) = tokenIn < tokenOut ? (tokenIn, tokenOut) : (tokenOut, tokenIn);
        address expected = address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", V2_FACTORY, keccak256(abi.encodePacked(t0, t1)), V2_INIT_HASH))))
        );
        if (pair != expected) revert BadPool();
        bool inIs0 = tokenIn == t0;

        // ideal = what amountIn would earn with no transfer tax, at the reserves before we pay
        (uint256 r0, uint256 r1,) = IV2Pair(pair).getReserves();
        ideal = inIs0 ? _v2Out(amountIn, r0, r1) : _v2Out(amountIn, r1, r0);

        _transfer(tokenIn, pair, amountIn);
        // re-read: a token may sync the pair during its own transfer (swap-back tokens)
        (r0, r1,) = IV2Pair(pair).getReserves();
        (uint256 rIn, uint256 rOut) = inIs0 ? (r0, r1) : (r1, r0);
        uint256 actualIn = IERC20Like(tokenIn).balanceOf(pair) - rIn;
        out = _v2Out(actualIn, rIn, rOut);
        if (out == 0) revert ZeroOut();
        IV2Pair(pair).swap(inIs0 ? 0 : out, inIs0 ? out : 0, address(this), "");
    }

    /// @dev PancakeSwap V2: 0.25% fee (9975/10000).
    function _v2Out(uint256 amountIn, uint256 rIn, uint256 rOut) internal pure returns (uint256) {
        if (amountIn == 0 || rIn == 0 || rOut == 0) return 0;
        uint256 inWithFee = amountIn * 9975;
        return (inWithFee * rOut) / (rIn * 10000 + inWithFee);
    }

    function _swapV3(Pool memory p, address tokenIn, address tokenOut, uint256 amountIn) private returns (uint256 out) {
        (address t0, address t1) = tokenIn < tokenOut ? (tokenIn, tokenOut) : (tokenOut, tokenIn);
        address expected = address(
            uint160(
                uint256(keccak256(abi.encodePacked(hex"ff", V3_DEPLOYER, keccak256(abi.encode(t0, t1, p.fee)), V3_INIT_HASH)))
            )
        );
        if (p.pool != expected) revert BadPool();
        bool zeroForOne = tokenIn == t0;
        if (amountIn > uint256(type(int256).max)) revert Overpay();

        bytes32 slot = _V3_POOL_SLOT;
        address pool = p.pool;
        assembly ("memory-safe") {
            tstore(slot, pool)
        }
        (int256 a0, int256 a1) = IV3Pool(pool).swap(
            address(this),
            zeroForOne,
            int256(amountIn),
            zeroForOne ? MIN_SQRT_RATIO_PLUS_1 : MAX_SQRT_RATIO_MINUS_1,
            abi.encode(tokenIn, amountIn)
        );
        assembly ("memory-safe") {
            tstore(slot, 0)
        }
        int256 outDelta = zeroForOne ? a1 : a0;
        if (outDelta >= 0) revert ZeroOut();
        out = uint256(-outDelta);
    }

    /// @notice PancakeSwap V3 swap callback: pay what we owe, only to the pool we are swapping on.
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        bytes32 slot = _V3_POOL_SLOT;
        address pool;
        assembly ("memory-safe") {
            pool := tload(slot)
        }
        if (pool == address(0) || msg.sender != pool) revert BadCallback();
        (address tokenIn, uint256 amountIn) = abi.decode(data, (address, uint256));
        uint256 owed = uint256(amount0Delta > 0 ? amount0Delta : amount1Delta);
        if (owed > amountIn) revert Overpay();
        _transfer(tokenIn, pool, owed);
    }

    function _swapInf(Pool memory p, address tokenIn, address tokenOut, uint256 amountIn) private returns (uint256 out) {
        (address c0, address c1) = tokenIn < tokenOut ? (tokenIn, tokenOut) : (tokenOut, tokenIn);
        if (amountIn > uint256(type(int256).max)) revert Overpay();
        InfPoolKey memory key = InfPoolKey(c0, c1, p.hooks, INF_CL_MANAGER, p.fee, p.parameters);
        bytes memory r = IInfVault(INF_VAULT).lock(abi.encode(key, tokenIn == c0, tokenIn, tokenOut, amountIn));
        out = abi.decode(r, (uint256));
    }

    /// @notice Infinity Vault lock callback. The Vault only ever calls back the address that locked.
    function lockAcquired(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != INF_VAULT) revert BadCallback();
        (InfPoolKey memory key, bool zeroForOne, address tokenIn, address tokenOut, uint256 amountIn) =
            abi.decode(data, (InfPoolKey, bool, address, address, uint256));

        int256 delta = IInfCLPoolManager(INF_CL_MANAGER).swap(
            key,
            InfSwapParams(zeroForOne, -int256(amountIn), zeroForOne ? MIN_SQRT_RATIO_PLUS_1 : MAX_SQRT_RATIO_MINUS_1),
            ""
        );
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        (int128 dIn, int128 dOut) = zeroForOne ? (d0, d1) : (d1, d0);
        if (dIn > 0 || dOut <= 0) revert ZeroOut();

        uint256 owed = uint256(int256(-dIn));
        if (owed > amountIn) revert Overpay(); // never pay more than asked, whatever a hook does
        if (owed > 0) {
            if (tokenIn == NATIVE) {
                IInfVault(INF_VAULT).settle{value: owed}();
            } else {
                IInfVault(INF_VAULT).sync(tokenIn);
                _transfer(tokenIn, INF_VAULT, owed);
                IInfVault(INF_VAULT).settle();
            }
        }
        uint256 out = uint256(int256(dOut));
        IInfVault(INF_VAULT).take(tokenOut, address(this), out);
        return abi.encode(out);
    }

    // ------------------------------------------------------------------ helpers

    function _balance(address token) internal view returns (uint256) {
        return token == NATIVE ? address(this).balance : IERC20Like(token).balanceOf(address(this));
    }

    /// @dev Transfer that accepts tokens returning nothing, and fails closed on false or revert.
    function _transfer(address token, address to, uint256 amount) internal {
        (bool ok, bytes memory ret) = token.call(abi.encodeCall(IERC20Like.transfer, (to, amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed(token);
    }

    function _sendNative(address to, uint256 amount) internal {
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed(NATIVE);
    }

    /// @dev Basis points of `loss` relative to `base` (0 when there is no loss).
    function _bps(uint256 base, uint256 got) internal pure returns (uint256) {
        if (base == 0 || got >= base) return 0;
        return ((base - got) * 10_000) / base;
    }

    receive() external payable virtual {}
}
