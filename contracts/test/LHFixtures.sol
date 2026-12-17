// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/*
 * Honeypot fixtures for the LHExecutor fork tests. Written for these tests only: each one copies
 * a trap pattern seen in real launches, in the simplest form that still trips it.
 * "AMM" = any address that holds pool liquidity (V2 pair, V3 pool, Infinity Vault).
 */

contract FixToken is ERC20 {
    address public immutable deployer;
    mapping(address => bool) public amm;

    constructor(string memory n) ERC20(n, n) {
        deployer = msg.sender;
        _mint(msg.sender, 1e30);
    }

    function setAmm(address a, bool v) external {
        require(msg.sender == deployer, "only deployer");
        amm[a] = v;
    }

    function _exempt(address from, address to) internal view returns (bool) {
        return from == address(0) || from == deployer || to == deployer;
    }
}

/// Absurd supply (1e46 raw), like some fresh meme tokens: exercises share-math overflow headroom.
contract HugeToken is FixToken {
    constructor() FixToken("HUGE") {
        _mint(msg.sender, 1e46);
    }
}

/// Buy/sell tax taken on transfers from/to an AMM, sent to the deployer. 9_900 = the "99% sell tax" trap.
contract TaxToken is FixToken {
    uint256 public immutable buyBps;
    uint256 public immutable sellBps;

    constructor(uint256 buyBps_, uint256 sellBps_) FixToken("TAX") {
        buyBps = buyBps_;
        sellBps = sellBps_;
    }

    function _update(address from, address to, uint256 v) internal override {
        uint256 bps = _exempt(from, to) ? 0 : amm[from] ? buyBps : amm[to] ? sellBps : 0;
        uint256 tax = (v * bps) / 10_000;
        if (tax != 0) super._update(from, deployer, tax);
        super._update(from, to, v - tax);
    }
}

/// Every buyer is blacklisted on receipt, so its first transfer out reverts.
contract BlacklistOnBuyToken is FixToken {
    mapping(address => bool) public blacklisted;

    constructor() FixToken("BLK") {}

    function _update(address from, address to, uint256 v) internal override {
        require(!blacklisted[from], "blacklisted");
        if (!_exempt(from, to) && amm[from]) blacklisted[to] = true;
        super._update(from, to, v);
    }
}

/// Max sell size of 1 token: anything bigger sent to an AMM reverts.
contract MaxTxToken is FixToken {
    uint256 public constant MAX_SELL = 1e18;

    constructor() FixToken("MAX") {}

    function _update(address from, address to, uint256 v) internal override {
        if (!_exempt(from, to) && amm[to]) require(v <= MAX_SELL, "max tx");
        super._update(from, to, v);
    }
}

/// Only AMMs (and the deployer) can send: buying works, nothing else does.
contract TransferBlockedToken is FixToken {
    constructor() FixToken("BLOCK") {}

    function _update(address from, address to, uint256 v) internal override {
        if (!_exempt(from, to)) require(amm[from], "trading paused");
        super._update(from, to, v);
    }
}

// ----------------------------------------------------------------------------- Infinity hooks

struct HookPoolKey {
    address currency0;
    address currency1;
    address hooks;
    address poolManager;
    uint24 fee;
    bytes32 parameters;
}

struct HookSwapParams {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

/// beforeSwap-only hook (bitmap bit 6). With native BNB as currency0, a sell is token -> BNB (!zeroForOne).
abstract contract SellTrapHook {
    uint16 public constant BITMAP = uint16(1) << 6;

    function getHooksRegistrationBitmap() external pure returns (uint16) {
        return BITMAP;
    }

    function beforeSwap(address, HookPoolKey calldata, HookSwapParams calldata params, bytes calldata)
        external
        view
        returns (bytes4, int256, uint24)
    {
        return (this.beforeSwap.selector, 0, _onSwap(!params.zeroForOne));
    }

    function _onSwap(bool isSell) internal view virtual returns (uint24 lpFeeOverride);
}

/// Reverts every sell.
contract RevertOnSellHook is SellTrapHook {
    function _onSwap(bool isSell) internal pure override returns (uint24) {
        require(!isSell, "no sells");
        return 0;
    }
}

/// Dynamic-fee pool: 0.25% on buys, 99% LP fee on sells (the "fee honeypot" seen on Infinity).
contract FeeTrapHook is SellTrapHook {
    uint24 internal constant OVERRIDE_FEE_FLAG = 0x400000;

    function _onSwap(bool isSell) internal pure override returns (uint24) {
        return (isSell ? 990_000 : 2_500) | OVERRIDE_FEE_FLAG;
    }
}
