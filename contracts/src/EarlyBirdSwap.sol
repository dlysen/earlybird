// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IPancakeV2Router {
    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;
}

interface IPancakeV3Router {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IWBNB {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/**
 * @title EarlyBirdSwap
 * @notice Popular-token swaps for EarlyBird members, with a platform fee.
 *
 * The member swaps from their own wallet through PancakeSwap V2 or V3; the bought tokens go straight to the
 * member (buys) or the USDT/BNB proceeds do (sells). This contract never keeps a balance between calls.
 *
 * The fee is always taken in a base asset (USDT or BNB): from the input on a buy (input must be a base asset),
 * from the output on a sell (output must be a base asset). USDT <-> BNB works either way (the BNB row of the
 * page): buying BNB with USDT is a sell (fee from the BNB out), selling BNB for USDT is a buy (fee from the BNB in). The fee goes to `feeRecipient` (the cold wallet) in the same
 * transaction. `feeBps` is capped at MAX_FEE_BPS; the owner can change the fee, the recipient and pause.
 *
 * Routes: V2 `path` (address[]) or V3 `path` (packed token/fee/token bytes, PancakeSwap SwapRouter). The page
 * quotes both and sends the better one. The routers are immutable.
 */
contract EarlyBirdSwap is Ownable2Step, ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    uint16 public constant MAX_FEE_BPS = 100; // 1%
    uint256 private constant BPS = 10_000;

    IPancakeV2Router public immutable V2_ROUTER;
    IPancakeV3Router public immutable V3_ROUTER;
    address public immutable WBNB;
    address public immutable USDT;

    address public feeRecipient;
    uint16 public feeBps;
    bool public paused;

    event Swapped(
        address indexed user,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 fee,
        address feeAsset,
        uint8 route
    );
    event FeeSet(uint16 feeBps);
    event FeeRecipientSet(address recipient);
    event PausedSet(bool paused);

    error IsPaused();
    error BadFee();
    error BadPath();
    error BadAmount();
    error Expired();
    error MinOut(uint256 got, uint256 min);
    error NativeFailed();
    error ZeroAddress();
    error NotAllowed();

    uint8 private constant ROUTE_V2 = 2;
    uint8 private constant ROUTE_V3 = 3;

    constructor(address owner_, address v2Router, address v3Router, address wbnb, address usdt, address feeRecipient_, uint16 feeBps_)
        Ownable(owner_)
    {
        if (v2Router == address(0) || v3Router == address(0) || wbnb == address(0) || usdt == address(0) || feeRecipient_ == address(0)) {
            revert ZeroAddress();
        }
        if (feeBps_ > MAX_FEE_BPS) revert BadFee();
        V2_ROUTER = IPancakeV2Router(v2Router);
        V3_ROUTER = IPancakeV3Router(v3Router);
        WBNB = wbnb;
        USDT = usdt;
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
    }

    /// @dev only WBNB unwraps send BNB here
    receive() external payable {
        if (msg.sender != WBNB) revert NativeFailed();
    }

    // ------------------------------------------------------------------ buys (fee from the input)

    /**
     * @notice Buy along a V2 path. Pay BNB (msg.value, path[0] = WBNB) or a base token (amountIn, approved).
     * @param minOut minimum tokens the member receives (checked on their balance change, fee-on-transfer safe)
     */
    function buyV2(address[] calldata path, uint256 amountIn, uint256 minOut, uint256 deadline) external payable nonReentrant {
        _live(deadline);
        if (path.length < 2 || path.length > 4 || !_isBase(path[0]) || path[path.length - 1] == path[0]) revert BadPath();
        uint256 pre = IERC20(path[0]).balanceOf(address(this));
        (uint256 net, uint256 fee) = _takeIn(path[0], amountIn);
        IERC20(path[0]).forceApprove(address(V2_ROUTER), net);
        IERC20 out = IERC20(path[path.length - 1]);
        uint256 before = out.balanceOf(msg.sender);
        V2_ROUTER.swapExactTokensForTokensSupportingFeeOnTransferTokens(net, 0, path, msg.sender, deadline);
        net -= _settle(path[0], address(V2_ROUTER), pre);
        uint256 got = out.balanceOf(msg.sender) - before;
        if (got < minOut || got == 0) revert MinOut(got, minOut);
        emit Swapped(msg.sender, _inAsset(path[0]), address(out), net + fee, got, fee, _inAsset(path[0]), ROUTE_V2);
    }

    /**
     * @notice Buy along a V3 path (packed bytes, first token = base, last = the token bought).
     *         Pay BNB (msg.value, first token = WBNB) or a base token (amountIn, approved).
     */
    function buyV3(bytes calldata path, uint256 amountIn, uint256 minOut, uint256 deadline) external payable nonReentrant {
        _live(deadline);
        (address tokenIn, address tokenOut) = _ends(path);
        if (!_isBase(tokenIn) || tokenOut == tokenIn) revert BadPath();
        uint256 pre = IERC20(tokenIn).balanceOf(address(this));
        (uint256 net, uint256 fee) = _takeIn(tokenIn, amountIn);
        IERC20(tokenIn).forceApprove(address(V3_ROUTER), net);
        IERC20 out = IERC20(tokenOut);
        uint256 before = out.balanceOf(msg.sender);
        V3_ROUTER.exactInput(
            IPancakeV3Router.ExactInputParams({path: path, recipient: msg.sender, deadline: deadline, amountIn: net, amountOutMinimum: 0})
        );
        net -= _settle(tokenIn, address(V3_ROUTER), pre); // a partial fill: the unused input goes back
        uint256 got = out.balanceOf(msg.sender) - before;
        if (got < minOut || got == 0) revert MinOut(got, minOut);
        emit Swapped(msg.sender, _inAsset(tokenIn), tokenOut, net + fee, got, fee, _inAsset(tokenIn), ROUTE_V3);
    }

    // ------------------------------------------------------------------ sells (fee from the output)

    /**
     * @notice Sell along a V2 path (last token = USDT or WBNB). `toNative`: get BNB instead of WBNB.
     * @param minOut minimum the member receives after the fee
     */
    function sellV2(address[] calldata path, uint256 amountIn, uint256 minOut, uint256 deadline, bool toNative) external nonReentrant {
        _live(deadline);
        if (path.length < 2 || path.length > 4 || !_isBase(path[path.length - 1]) || path[0] == path[path.length - 1]) revert BadPath();
        uint256 pre = IERC20(path[0]).balanceOf(address(this));
        uint256 inGot = _pullToken(path[0], amountIn);
        IERC20(path[0]).forceApprove(address(V2_ROUTER), inGot);
        IERC20 out = IERC20(path[path.length - 1]);
        uint256 before = out.balanceOf(address(this));
        V2_ROUTER.swapExactTokensForTokensSupportingFeeOnTransferTokens(inGot, 0, path, address(this), deadline);
        inGot -= _settle(path[0], address(V2_ROUTER), pre);
        _payOut(path[0], inGot, address(out), out.balanceOf(address(this)) - before, minOut, toNative, ROUTE_V2);
    }

    /// @notice Sell along a V3 path (packed bytes, last token = USDT or WBNB). `toNative`: get BNB.
    function sellV3(bytes calldata path, uint256 amountIn, uint256 minOut, uint256 deadline, bool toNative) external nonReentrant {
        _live(deadline);
        (address tokenIn, address tokenOut) = _ends(path);
        if (!_isBase(tokenOut) || tokenIn == tokenOut) revert BadPath();
        uint256 pre = IERC20(tokenIn).balanceOf(address(this));
        uint256 inGot = _pullToken(tokenIn, amountIn);
        IERC20(tokenIn).forceApprove(address(V3_ROUTER), inGot);
        IERC20 out = IERC20(tokenOut);
        uint256 before = out.balanceOf(address(this));
        V3_ROUTER.exactInput(
            IPancakeV3Router.ExactInputParams({path: path, recipient: address(this), deadline: deadline, amountIn: inGot, amountOutMinimum: 0})
        );
        inGot -= _settle(tokenIn, address(V3_ROUTER), pre);
        _payOut(tokenIn, inGot, tokenOut, out.balanceOf(address(this)) - before, minOut, toNative, ROUTE_V3);
    }

    // ------------------------------------------------------------------ owner

    /// @notice Disabled: a renounced owner would freeze the fee, the recipient and the pause for good. (Audit I-1.)
    function renounceOwnership() public view override onlyOwner {
        revert NotAllowed();
    }

    function setFee(uint16 bps) external onlyOwner {
        if (bps > MAX_FEE_BPS) revert BadFee();
        feeBps = bps;
        emit FeeSet(bps);
    }

    function setFeeRecipient(address r) external onlyOwner {
        if (r == address(0)) revert ZeroAddress();
        feeRecipient = r;
        emit FeeRecipientSet(r);
    }

    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    /// @notice Anything left here by mistake (a direct transfer) goes to the fee recipient. Never a member's funds:
    ///         swaps keep no balance between calls.
    function rescue(address token) external onlyOwner {
        if (token == address(0)) {
            _sendNative(feeRecipient, address(this).balance);
        } else {
            IERC20(token).safeTransfer(feeRecipient, IERC20(token).balanceOf(address(this)));
        }
    }

    // ------------------------------------------------------------------ views

    /// @notice The fee on `amount` of a base asset at the current rate.
    function feeOf(uint256 amount) public view returns (uint256) {
        return (amount * feeBps) / BPS;
    }

    // ------------------------------------------------------------------ internals

    function _live(uint256 deadline) private view {
        if (paused) revert IsPaused();
        if (block.timestamp > deadline) revert Expired();
    }

    function _isBase(address t) private view returns (bool) {
        return t == USDT || t == WBNB;
    }

    /// @dev BNB in is reported as address(0) in events
    function _inAsset(address t) private view returns (address) {
        return t == WBNB && msg.value != 0 ? address(0) : t;
    }

    /// @dev Pull the buy input (BNB is wrapped), send the fee, return what is left to swap.
    function _takeIn(address tokenIn, uint256 amountIn) private returns (uint256 net, uint256 fee) {
        uint256 gross;
        if (msg.value != 0) {
            if (tokenIn != WBNB || amountIn != msg.value) revert BadAmount();
            gross = msg.value;
            fee = feeOf(gross);
            if (fee != 0) _sendNative(feeRecipient, fee);
            net = gross - fee;
            IWBNB(WBNB).deposit{value: net}();
        } else {
            if (amountIn == 0) revert BadAmount();
            gross = _pullToken(tokenIn, amountIn); // USDT / WBNB: no transfer tax, but measured anyway
            fee = feeOf(gross);
            if (fee != 0) IERC20(tokenIn).safeTransfer(feeRecipient, fee);
            net = gross - fee;
        }
        if (net == 0) revert BadAmount();
    }

    /// @dev transferFrom the member; returns what actually arrived (fee-on-transfer safe)
    function _pullToken(address token, uint256 amount) private returns (uint256 got) {
        if (amount == 0) revert BadAmount();
        IERC20 t = IERC20(token);
        uint256 before = t.balanceOf(address(this));
        t.safeTransferFrom(msg.sender, address(this), amount);
        got = t.balanceOf(address(this)) - before;
        if (got == 0) revert BadAmount();
    }

    /// @dev Sell proceeds: fee to the recipient, the rest to the member (BNB if `toNative` and the output is WBNB)
    function _payOut(address tokenIn, uint256 amountIn, address outToken, uint256 got, uint256 minOut, bool toNative, uint8 route)
        private
    {
        uint256 fee = feeOf(got);
        uint256 net = got - fee;
        if (net < minOut || net == 0) revert MinOut(net, minOut);
        bool native = toNative && outToken == WBNB;
        if (native) {
            IWBNB(WBNB).withdraw(got);
            if (fee != 0) _sendNative(feeRecipient, fee);
            _sendNative(msg.sender, net);
        } else {
            if (fee != 0) IERC20(outToken).safeTransfer(feeRecipient, fee);
            IERC20(outToken).safeTransfer(msg.sender, net);
        }
        address asset = native ? address(0) : outToken;
        emit Swapped(msg.sender, tokenIn, asset, amountIn, net, fee, asset, route);
    }

    /**
     * @dev After a router call: the input the router did not take (a V3 partial fill) goes back to the member,
     *      and the router's allowance is cleared. Returns the amount refunded. (Audit L-1.)
     */
    function _settle(address tokenIn, address router, uint256 pre) private returns (uint256 left) {
        IERC20(tokenIn).forceApprove(router, 0);
        uint256 bal = IERC20(tokenIn).balanceOf(address(this));
        if (bal <= pre) return 0;
        left = bal - pre;
        if (tokenIn == WBNB && msg.value != 0) {
            IWBNB(WBNB).withdraw(left);
            _sendNative(msg.sender, left);
        } else {
            IERC20(tokenIn).safeTransfer(msg.sender, left);
        }
    }

    function _sendNative(address to, uint256 amount) private {
        if (amount == 0) return;
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert NativeFailed();
    }

    /// @dev First and last token of a packed V3 path (20-byte token, then 3-byte fee + 20-byte token per hop)
    function _ends(bytes calldata path) private pure returns (address a, address b) {
        uint256 n = path.length;
        if (n < 43 || (n - 20) % 23 != 0 || n > 20 + 23 * 3) revert BadPath();
        a = address(bytes20(path[0:20]));
        b = address(bytes20(path[n - 20:n]));
    }
}
