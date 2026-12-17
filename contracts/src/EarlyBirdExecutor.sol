// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {LHSwap, IWBNB, IERC20Like, IV2Pair} from "./LHSwap.sol";

interface IERC20Allow {
    function allowance(address owner, address spender) external view returns (uint256);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/*
 * EarlyBirdExecutor — multi-user, approve-and-forget trading executor.
 *
 * How a user joins:
 *   1. approve(USDT -> this contract). The contract can only ever pull USDT, never another asset.
 *   2. configure(riskBps, maxTradesPerDay): e.g. (100, 10) = 1% of wallet USDT per trade, at most 10
 *      trades in any 24 h window.
 *   3. send BNB to this contract (plain transfer or depositGas). It is credited as gas credit and
 *      forwarded at once to the operator (the executor wallet that pays every tx's gas).
 *      tradesLeft(user) = gasCredit / feePerTrade. One trade = one buy and all of its exits.
 *   4. Keep more than MIN_WALLET_USDT in the wallet: a pull never takes the wallet below it.
 *
 * How a trade runs (operator = executor wallet, signed by the isolated signer):
 *   buyFor(params, users[]) pulls min(riskBps x balance, balance - floor) of USDT from each eligible
 *   user (computed HERE: the operator cannot choose amounts), swaps USDT -> WBNB on the canonical
 *   PancakeSwap V2 pair (skipped for USDT-quoted pools), buys the token, test-sells a slice in the
 *   same tx (honeypots revert), refunds the test-sell proceeds pro rata in USDT and records each
 *   user's shares of the pooled position in a lot.
 *   sellLot(lotId, bps, minUsdtOut) sells bps of every holder's shares and pays each holder in USDT in
 *   the same tx. The keeper may call it too (emergency exits).
 *   exitMine / exitMineVia: any user sells their own share at any time, paused or not, on the lot's
 *   pool or on any authenticated V2 pair of their choice.
 *
 * What a compromised operator can do at most (enforced here, audit C-1):
 *   - per user, one buy per MIN_BUY_INTERVAL and at most maxTradesPerDay (1..MAX_TRADES_PER_DAY, the
 *     user's choice, never unlimited) per window, so the worst case per 24 h is about
 *     riskBps x maxTradesPerDay of the balance (2x that across a window boundary);
 *   - every buy carries a test-sell and tax / round-trip limits under immutable ceilings.
 * Admin powers that could redirect funds are timelocked by ADMIN_DELAY (audit H-1): changing the
 * operator or keeper, and re-pointing a lot's exit pool. Pausing new buys and removing the keeper act
 * at once (they only reduce power). There is no withdraw: no role can take USDT, positions or
 * proceeds. Residual trust: the operator chooses WHICH token to buy and the price floor of planned
 * exits (audit M-1, documented for users).
 */
contract EarlyBirdExecutor is LHSwap, Ownable2Step, ReentrancyGuardTransient {
    struct Account {
        uint16 riskBps; // share of wallet USDT per trade
        uint16 maxTradesPerDay; // 1..MAX_TRADES_PER_DAY per window
        uint16 tradesInWindow;
        uint40 windowStart; // first buy of the current 24 h window
        uint40 lastBuy;
        bool active;
        uint128 gasCredit; // BNB (wei) prepaid for gas
        uint64 trades; // lifetime buys joined
    }

    struct BuyParams {
        Pool pool;
        address token;
        address quote; // WBNB, USDT, or address(0) = native BNB (Infinity CL only)
        uint256 minTokensPerUsdt; // 1e18-scaled: tokens out (before the test-sell) per 1 USDT; > 0
        uint16 testSellBps; // 1..5000, always
        uint16 maxBuyTaxBps; // <= MAX_TAX_BPS
        uint16 maxSellTaxBps; // <= MAX_TAX_BPS
        uint16 maxRoundTripBps; // <= MAX_ROUND_TRIP_BPS
        uint64 deadlineBlock; // 0 = none
        address builder; // tip recipient
        uint256 tip; // == msg.value, paid by the operator, only when the buy passes
    }

    struct Lot {
        address token;
        address quote;
        Pool pool;
        address[] users;
        uint256[] shares; // position shares per user (token-level share units)
        uint256 open; // sum of shares still held
    }

    struct BuyResult {
        uint256 usdtIn;
        uint256 quoteIn;
        uint256 tokensOut;
        uint256 tokensKept; // measured balance change of the executor
        uint256 testSold;
        uint256 buyTaxBps;
        uint256 sellTaxBps;
        uint256 roundTripBps;
        uint256 minted;
        uint256 usdtBack;
    }

    struct PendingRoles {
        address operator;
        address keeper;
        uint64 eta; // 0 = nothing pending
    }

    struct PendingPool {
        Pool pool;
        address quote;
        uint64 eta;
    }

    uint16 public constant MIN_RISK_BPS = 10; // 0.1%
    uint16 public constant MAX_RISK_BPS = 1000; // 10%
    uint16 public constant MAX_TRADES_PER_DAY = 50;
    /// @dev riskBps x maxTradesPerDay may not exceed this: caps one day's exposure near 30% of the wallet (re-audit N-3)
    uint32 public constant MAX_DAILY_RISK_BPS = 3000;
    uint256 public constant MIN_BUY_INTERVAL = 30; // seconds between two buys for one user
    uint256 public constant WINDOW = 1 days;
    uint256 public constant MAX_USERS_PER_LOT = 100;
    uint16 public constant MAX_TAX_BPS = 2500;
    uint16 public constant MAX_ROUND_TRIP_BPS = 3000;
    uint16 public constant MAX_TEST_SELL_BPS = 5000;
    uint256 public constant MIN_ADMIN_DELAY = 1 hours;
    /// @dev virtual shares / assets (ERC-4626 style) against share-inflation on re-buys (audit M-3)
    uint256 internal constant VIRTUAL_SHARES = 1e6;

    uint8 internal constant SKIP_INACTIVE = 1;
    uint8 internal constant SKIP_NO_GAS = 2;
    uint8 internal constant SKIP_LOW_BALANCE = 3;
    uint8 internal constant SKIP_ALLOWANCE = 4;
    uint8 internal constant SKIP_DAILY_CAP = 5;
    uint8 internal constant SKIP_PULL_FAILED = 6;
    uint8 internal constant SKIP_TOO_SOON = 7;

    uint8 internal constant HP_BUY_TAX = 1;
    uint8 internal constant HP_SELL_TAX = 2;
    uint8 internal constant HP_ROUND_TRIP = 3;
    uint8 internal constant HP_NO_TEST = 4;

    address public immutable USDT;
    address public immutable USDT_WBNB_PAIR; // canonical PancakeSwap V2 pair, derived by CREATE2
    uint256 public immutable MIN_WALLET_USDT;
    uint256 public immutable MAX_FEE_PER_TRADE;
    uint256 public immutable ADMIN_DELAY;

    address public operator;
    address public keeper;
    uint256 public feePerTrade;
    bool public paused;
    PendingRoles public pendingRoles;
    mapping(uint256 => PendingPool) public pendingPool;

    mapping(address => Account) public accounts;
    mapping(uint256 => Lot) internal _lots;
    uint256 public lotCount;
    /// @notice token => total shares across all lots (the executor's token balance is split by these)
    mapping(address => uint256) public totalShares;
    /// @notice USDT a payout could not deliver (transfer failed): the user takes it with claim()
    mapping(address => uint256) public claimable;
    uint256 public totalClaimable;

    event AccountSet(address indexed user, uint16 riskBps, uint16 maxTradesPerDay, bool active);
    event GasDeposited(address indexed user, uint256 amount, uint256 credit);
    event GasRefunded(address indexed user, uint256 amount, uint256 credit);
    event Skipped(uint256 indexed lotId, address indexed user, uint8 reason);
    event Joined(uint256 indexed lotId, address indexed user, uint256 usdtIn, uint256 shares);
    event Bought(
        uint256 indexed lotId,
        address indexed token,
        uint256 usdtIn,
        uint256 tokensKept,
        uint256 sharesMinted,
        uint256 usdtBack,
        uint256 buyTaxBps,
        uint256 sellTaxBps,
        uint256 roundTripBps
    );
    event Sold(uint256 indexed lotId, address indexed token, uint256 sharesSold, uint256 tokensSold, uint256 usdtOut, bool emergency);
    event Paid(uint256 indexed lotId, address indexed user, uint256 usdt);
    event PayoutDeferred(uint256 indexed lotId, address indexed user, uint256 usdt);
    event Claimed(address indexed user, uint256 usdt);
    event Abandoned(uint256 indexed lotId, address indexed user, uint256 shares);
    event RolesProposed(address operator, address keeper, uint64 eta);
    event RolesCancelled();
    event OperatorSet(address operator);
    event KeeperSet(address keeper);
    event LotPoolProposed(uint256 indexed lotId, bytes32 route, uint64 eta);
    event LotPoolSet(uint256 indexed lotId, bytes32 route);
    event FeeSet(uint256 feePerTrade);
    event PausedSet(bool paused);

    error Expired();
    error BadValue();
    error BadAsset();
    error BadRisk();
    error BadUsers();
    error BadLot();
    error BadGuard();
    error NoBuyers();
    error MinOut(uint256 got);
    error Honeypot(uint8 reason, uint256 bps);
    error NotAllowed();
    error ZeroAddress();
    error IsPaused();
    error DeadPosition();
    error FeeTooHigh();
    error NotReady(uint64 eta);
    error NothingPending();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotAllowed();
        _;
    }

    constructor(
        address owner_,
        address operator_,
        address keeper_,
        address usdt,
        uint256 minWalletUsdt,
        uint256 maxFeePerTrade,
        uint256 feePerTrade_,
        uint256 adminDelay,
        address wbnb,
        address v2Factory,
        bytes32 v2InitHash,
        address v3Deployer,
        bytes32 v3InitHash,
        address infVault,
        address infClManager
    ) LHSwap(wbnb, v2Factory, v2InitHash, v3Deployer, v3InitHash, infVault, infClManager) Ownable(owner_) {
        if (operator_ == address(0) || usdt == address(0)) revert ZeroAddress();
        if (operator_ == owner_) revert NotAllowed();
        if (feePerTrade_ > maxFeePerTrade) revert FeeTooHigh();
        if (adminDelay < MIN_ADMIN_DELAY) revert BadValue();
        USDT = usdt;
        (address t0, address t1) = usdt < wbnb ? (usdt, wbnb) : (wbnb, usdt);
        USDT_WBNB_PAIR = address(
            uint160(uint256(keccak256(abi.encodePacked(hex"ff", v2Factory, keccak256(abi.encodePacked(t0, t1)), v2InitHash))))
        );
        MIN_WALLET_USDT = minWalletUsdt;
        MAX_FEE_PER_TRADE = maxFeePerTrade;
        ADMIN_DELAY = adminDelay;
        feePerTrade = feePerTrade_;
        operator = operator_;
        keeper = keeper_;
        emit OperatorSet(operator_);
        emit KeeperSet(keeper_);
        emit FeeSet(feePerTrade_);
    }

    // ================================================================== users

    /// @notice Join (or update): risk per trade (bps of wallet USDT) and the most trades in any 24 h window.
    function configure(uint16 riskBps, uint16 maxTradesPerDay) external {
        if (riskBps < MIN_RISK_BPS || riskBps > MAX_RISK_BPS) revert BadRisk();
        if (maxTradesPerDay == 0 || maxTradesPerDay > MAX_TRADES_PER_DAY) revert BadRisk();
        if (uint32(riskBps) * maxTradesPerDay > MAX_DAILY_RISK_BPS) revert BadRisk();
        Account storage a = accounts[msg.sender];
        a.riskBps = riskBps;
        a.maxTradesPerDay = maxTradesPerDay;
        a.active = true;
        emit AccountSet(msg.sender, riskBps, maxTradesPerDay, true);
    }

    /// @notice Pause / resume the bot for yourself (revoking the USDT approval also stops it).
    function setActive(bool active) external {
        Account storage a = accounts[msg.sender];
        if (active && a.riskBps == 0) revert BadRisk();
        a.active = active;
        emit AccountSet(msg.sender, a.riskBps, a.maxTradesPerDay, active);
    }

    /// @notice Prepay gas. Credited to you, forwarded to the operator (executor wallet).
    function depositGas() external payable {
        _credit(msg.sender, msg.value);
    }

    /// @dev Plain BNB from a user = gas deposit. WBNB unwraps and Infinity native takes are trade flow.
    receive() external payable override {
        if (msg.sender == WBNB || msg.sender == INF_VAULT) return;
        _credit(msg.sender, msg.value);
    }

    /// @notice Sell your own share of a lot on the lot's pool, whatever the bot or the pause state.
    function exitMine(uint256 lotId, uint256 idx, uint256 minUsdtOut) external nonReentrant returns (uint256 usdtOut) {
        Lot storage l = _lot(lotId);
        usdtOut = _exitOwn(lotId, l, idx, minUsdtOut, l.pool, l.quote);
    }

    /// @notice Same, on a V2 pair of your choice (token/WBNB or token/USDT, CREATE2-checked): an exit
    ///         nobody can re-point or trap.
    function exitMineVia(uint256 lotId, uint256 idx, uint256 minUsdtOut, address pair, address quote)
        external
        nonReentrant
        returns (uint256 usdtOut)
    {
        Lot storage l = _lot(lotId);
        if (quote != WBNB && quote != USDT) revert BadAsset();
        usdtOut = _exitOwn(lotId, l, idx, minUsdtOut, Pool(Route.V2, pair, 0, address(0), bytes32(0)), quote);
    }

    /// @notice Give up your share without selling (dust too small to swap, or a dead token). Your
    ///         shares are burned; their tokens stay with the remaining holders.
    function abandon(uint256 lotId, uint256 idx) external nonReentrant {
        Lot storage l = _lot(lotId);
        if (idx >= l.users.length || l.users[idx] != msg.sender) revert NotAllowed();
        uint256 s = l.shares[idx];
        if (s == 0) revert NotAllowed();
        l.shares[idx] = 0;
        l.open -= s;
        totalShares[l.token] -= s;
        emit Abandoned(lotId, msg.sender, s);
    }

    /// @notice Take USDT a payout could not deliver to you.
    function claim() external nonReentrant {
        uint256 x = claimable[msg.sender];
        if (x == 0) revert BadValue();
        claimable[msg.sender] = 0;
        totalClaimable -= x;
        _transfer(USDT, msg.sender, x);
        emit Claimed(msg.sender, x);
    }

    // ================================================================== views

    function tradesLeft(address user) external view returns (uint256) {
        if (feePerTrade == 0) return type(uint256).max;
        return accounts[user].gasCredit / feePerTrade;
    }

    /// @notice USDT the next buy would pull from `user` (0 = would be skipped), and the skip reason.
    function nextTradeSize(address user) public view returns (uint256 amount, uint8 skip) {
        Account memory a = accounts[user];
        if (!a.active || a.riskBps == 0) return (0, SKIP_INACTIVE);
        if (a.gasCredit < feePerTrade) return (0, SKIP_NO_GAS);
        if (a.lastBuy != 0 && block.timestamp < uint256(a.lastBuy) + MIN_BUY_INTERVAL) return (0, SKIP_TOO_SOON);
        if (block.timestamp < uint256(a.windowStart) + WINDOW && a.tradesInWindow >= a.maxTradesPerDay) return (0, SKIP_DAILY_CAP);
        uint256 bal = IERC20Like(USDT).balanceOf(user);
        if (bal <= MIN_WALLET_USDT) return (0, SKIP_LOW_BALANCE);
        amount = (bal * a.riskBps) / 10_000;
        uint256 room = bal - MIN_WALLET_USDT; // never pull the wallet below the floor
        if (amount > room) amount = room;
        if (amount == 0) return (0, SKIP_LOW_BALANCE);
        if (IERC20Allow(USDT).allowance(user, address(this)) < amount) return (0, SKIP_ALLOWANCE);
    }

    function lot(uint256 lotId)
        external
        view
        returns (address token, address quote, Pool memory pool, address[] memory users, uint256[] memory shares, uint256 open)
    {
        Lot storage l = _lots[lotId];
        return (l.token, l.quote, l.pool, l.users, l.shares, l.open);
    }

    /// @notice Tokens currently backing `user`'s share in a lot.
    function tokensOf(uint256 lotId, uint256 idx) external view returns (uint256) {
        Lot storage l = _lots[lotId];
        if (idx >= l.shares.length) return 0;
        return _redeem(l.token, l.shares[idx]);
    }

    // ================================================================== operator

    function buyFor(BuyParams calldata p, address[] calldata users)
        external
        payable
        onlyOperator
        nonReentrant
        returns (uint256 lotId)
    {
        if (paused) revert IsPaused();
        _checkBuy(p);
        if (users.length == 0 || users.length > MAX_USERS_PER_LOT) revert BadUsers();

        lotId = ++lotCount;
        (uint256[] memory amounts, uint256 total) = _pull(lotId, users);
        if (total == 0) revert NoBuyers();

        BuyResult memory r;
        r.usdtIn = total;
        uint256 heldBefore = _balance(p.token);
        uint256 sharesBefore = totalShares[p.token];
        if (sharesBefore != 0 && heldBefore == 0) revert DeadPosition();

        r.quoteIn = _usdtToQuote(total, p.quote);
        _buyAndTest(p, r);
        // mint on what actually arrived, not on what the swaps reported (audit M-2)
        r.tokensKept = _balance(p.token) - heldBefore;
        if (r.tokensKept == 0) revert MinOut(0);
        r.minted = Math.mulDiv(r.tokensKept, sharesBefore + VIRTUAL_SHARES, heldBefore + 1);
        if (r.minted == 0) revert MinOut(0);
        totalShares[p.token] = sharesBefore + r.minted;

        Lot storage l = _lots[lotId];
        l.token = p.token;
        l.quote = p.quote;
        l.pool = p.pool;
        l.open = r.minted;
        _allocate(lotId, l, users, amounts, total, r.minted);

        // tip first: it is the only native BNB held, and a native-quote refund converts every wei held
        if (p.tip != 0) _sendNative(p.builder, p.tip);
        // test-sell proceeds and any partial-fill leftover, back to the buyers in USDT
        r.usdtBack = _payout(lotId, l.users, amounts, total, _allToUsdt(p.quote));
        emit Bought(lotId, p.token, r.usdtIn, r.tokensKept, r.minted, r.usdtBack, r.buyTaxBps, r.sellTaxBps, r.roundTripBps);
    }

    /// @notice Sell `bps` of every holder's remaining shares in a lot. Operator, or keeper (emergency).
    function sellLot(uint256 lotId, uint16 bps, uint256 minUsdtOut) external nonReentrant returns (uint256 usdtOut) {
        bool emergency = msg.sender == keeper && keeper != address(0);
        if (msg.sender != operator && !emergency) revert NotAllowed();
        if (bps == 0 || bps > 10_000) revert BadValue();
        Lot storage l = _lot(lotId);
        uint256 n = l.users.length;
        uint256[] memory sold = new uint256[](n);
        uint256 total;
        for (uint256 i; i < n; ++i) {
            uint256 s = l.shares[i];
            if (s == 0) continue;
            uint256 x = bps == 10_000 ? s : (s * bps) / 10_000;
            sold[i] = x;
            l.shares[i] = s - x;
            total += x;
        }
        if (total == 0) revert BadLot();
        usdtOut = _sellShares(lotId, l, sold, total, minUsdtOut, emergency, l.pool, l.quote);
    }

    /// @notice Return unused gas credit to a user (the operator holds the forwarded BNB).
    function refundGas(address user) external payable onlyOperator nonReentrant {
        Account storage a = accounts[user];
        if (msg.value == 0 || msg.value > a.gasCredit) revert BadValue();
        a.gasCredit -= uint128(msg.value);
        _sendNative(user, msg.value);
        emit GasRefunded(user, msg.value, a.gasCredit);
    }

    // ================================================================== owner

    /// @notice Queue a new operator and keeper; they take over after ADMIN_DELAY (users can see it coming).
    function proposeRoles(address operator_, address keeper_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        if (operator_ == owner() || operator_ == pendingOwner()) revert NotAllowed();
        uint64 eta = uint64(block.timestamp + ADMIN_DELAY);
        pendingRoles = PendingRoles(operator_, keeper_, eta);
        emit RolesProposed(operator_, keeper_, eta);
    }

    function applyRoles() external onlyOwner {
        PendingRoles memory pr = pendingRoles;
        if (pr.eta == 0) revert NothingPending();
        if (block.timestamp < pr.eta) revert NotReady(pr.eta);
        delete pendingRoles;
        operator = pr.operator;
        keeper = pr.keeper;
        emit OperatorSet(pr.operator);
        emit KeeperSet(pr.keeper);
    }

    function cancelRoles() external onlyOwner {
        delete pendingRoles;
        emit RolesCancelled();
    }

    /// @notice Remove the keeper now (only reduces power, so no delay).
    function revokeKeeper() external onlyOwner {
        keeper = address(0);
        emit KeeperSet(address(0));
    }

    function setFeePerTrade(uint256 fee) external onlyOwner {
        if (fee > MAX_FEE_PER_TRADE) revert FeeTooHigh();
        feePerTrade = fee;
        emit FeeSet(fee);
    }

    /// @notice Stops new buys only, at once. Sells, emergency sells and user exits keep working.
    function setPaused(bool p) external onlyOwner {
        paused = p;
        emit PausedSet(p);
    }

    /// @notice Queue a re-point of a lot's exit to another authenticated (V2 / V3) pool, e.g. after its
    ///         pool was drained. Applies after ADMIN_DELAY; holders can exitMineVia meanwhile.
    function proposeLotPool(uint256 lotId, Pool calldata pool, address quote) external onlyOwner {
        if (pool.route == Route.INF_CL) revert BadAsset();
        Lot storage l = _lot(lotId);
        _checkPair(l.token, quote, pool.route);
        uint64 eta = uint64(block.timestamp + ADMIN_DELAY);
        pendingPool[lotId] = PendingPool(pool, quote, eta);
        emit LotPoolProposed(lotId, keccak256(abi.encode(pool, quote)), eta);
    }

    function applyLotPool(uint256 lotId) external onlyOwner {
        PendingPool memory pp = pendingPool[lotId];
        if (pp.eta == 0) revert NothingPending();
        if (block.timestamp < pp.eta) revert NotReady(pp.eta);
        delete pendingPool[lotId];
        Lot storage l = _lot(lotId);
        l.pool = pp.pool;
        l.quote = pp.quote;
        emit LotPoolSet(lotId, keccak256(abi.encode(pp.pool, pp.quote)));
    }

    function cancelLotPool(uint256 lotId) external onlyOwner {
        if (pendingPool[lotId].eta == 0) revert NothingPending();
        delete pendingPool[lotId];
        emit LotPoolProposed(lotId, bytes32(0), 0);
    }

    /// @notice The owner may never be the operator (re-audit N-7): ownership can't move to it either.
    function transferOwnership(address newOwner) public override onlyOwner {
        if (newOwner == operator) revert NotAllowed();
        super.transferOwnership(newOwner);
    }

    function renounceOwnership() public view override onlyOwner {
        revert NotAllowed();
    }

    // ================================================================== internals

    function _credit(address user, uint256 amount) private {
        if (amount == 0) revert BadValue();
        Account storage a = accounts[user];
        a.gasCredit += uint128(amount);
        _sendNative(operator, amount);
        emit GasDeposited(user, amount, a.gasCredit);
    }

    function _lot(uint256 lotId) private view returns (Lot storage l) {
        l = _lots[lotId];
        if (l.token == address(0)) revert BadLot();
    }

    /// @dev Guard floors the operator cannot lower (audit C-1).
    function _checkBuy(BuyParams calldata p) private view {
        if (p.deadlineBlock != 0 && block.number > p.deadlineBlock) revert Expired();
        _checkPair(p.token, p.quote, p.pool.route);
        if (p.testSellBps == 0 || p.testSellBps > MAX_TEST_SELL_BPS) revert BadGuard();
        if (p.maxBuyTaxBps > MAX_TAX_BPS || p.maxSellTaxBps > MAX_TAX_BPS) revert BadGuard();
        if (p.maxRoundTripBps > MAX_ROUND_TRIP_BPS) revert BadGuard();
        if (p.minTokensPerUsdt == 0) revert BadGuard();
        if (msg.value != p.tip) revert BadValue();
        if (p.tip != 0 && p.builder == address(0)) revert ZeroAddress();
    }

    /// @dev Quote: WBNB, USDT, or native (Infinity CL). Position token: never a quote asset.
    function _checkPair(address token, address quote, Route route) private view {
        if (token == WBNB || token == NATIVE || token == USDT) revert BadAsset();
        if (quote != WBNB && quote != USDT && !(quote == NATIVE && route == Route.INF_CL)) revert BadAsset();
    }

    /// @dev Pull each eligible user's trade size. Users must be strictly ascending (no duplicates).
    function _pull(uint256 lotId, address[] calldata users) private returns (uint256[] memory amounts, uint256 total) {
        amounts = new uint256[](users.length);
        address prev;
        for (uint256 i; i < users.length; ++i) {
            address u = users[i];
            if (u <= prev) revert BadUsers();
            prev = u;
            (uint256 amount, uint8 skip) = nextTradeSize(u);
            if (skip == 0) {
                uint256 got = _pullFrom(u, amount);
                if (got == 0) skip = SKIP_PULL_FAILED;
                else {
                    _charge(u);
                    amounts[i] = got;
                    total += got;
                }
            }
            if (skip != 0) emit Skipped(lotId, u, skip);
        }
    }

    function _charge(address u) private {
        Account storage a = accounts[u];
        if (block.timestamp >= uint256(a.windowStart) + WINDOW) {
            a.windowStart = uint40(block.timestamp);
            a.tradesInWindow = 0;
        }
        a.tradesInWindow += 1;
        a.lastBuy = uint40(block.timestamp);
        a.trades += 1;
        a.gasCredit -= uint128(feePerTrade);
    }

    /// @dev transferFrom that never reverts the batch: returns the USDT actually received (0 on failure).
    function _pullFrom(address user, uint256 amount) private returns (uint256) {
        uint256 before = _balance(USDT);
        (bool ok, bytes memory ret) = USDT.call(abi.encodeCall(IERC20Allow.transferFrom, (user, address(this), amount)));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) return 0;
        return _balance(USDT) - before;
    }

    function _usdtToQuote(uint256 usdtIn, address quote) private returns (uint256 quoteIn) {
        if (quote == USDT) return usdtIn;
        quoteIn = _swap(_pairPool(), USDT, WBNB, usdtIn).received;
        if (quote == NATIVE) IWBNB(WBNB).withdraw(quoteIn);
    }

    function _buyAndTest(BuyParams calldata p, BuyResult memory r) private {
        SwapOut memory b = _swap(p.pool, p.quote, p.token, r.quoteIn);
        uint256 out = b.received;
        if (out < (r.usdtIn * p.minTokensPerUsdt) / 1e18) revert MinOut(out);
        r.tokensOut = out;
        r.buyTaxBps = _bps(b.quoted, out);
        if (r.buyTaxBps > p.maxBuyTaxBps) revert Honeypot(HP_BUY_TAX, r.buyTaxBps);

        r.testSold = (out * p.testSellBps) / 10_000;
        if (r.testSold == 0) revert Honeypot(HP_NO_TEST, 0);
        SwapOut memory s = _swap(p.pool, p.token, p.quote, r.testSold);
        r.sellTaxBps = _bps(s.ideal, s.received);
        if (r.sellTaxBps > p.maxSellTaxBps) revert Honeypot(HP_SELL_TAX, r.sellTaxBps);
        r.roundTripBps = _bps((r.quoteIn * r.testSold) / out, s.received);
        if (r.roundTripBps > p.maxRoundTripBps) revert Honeypot(HP_ROUND_TRIP, r.roundTripBps);
    }

    function _allocate(
        uint256 lotId,
        Lot storage l,
        address[] calldata users,
        uint256[] memory amounts,
        uint256 total,
        uint256 minted
    ) private {
        uint256 left = minted;
        uint256 last = _lastNonZero(amounts);
        for (uint256 i; i < users.length; ++i) {
            if (amounts[i] == 0) continue;
            uint256 s = i == last ? left : Math.mulDiv(minted, amounts[i], total);
            left -= s;
            l.users.push(users[i]);
            l.shares.push(s);
            emit Joined(lotId, users[i], amounts[i], s);
        }
        // compact the amounts so they line up with l.users for the payout
        uint256 k;
        for (uint256 i; i < amounts.length; ++i) {
            if (amounts[i] != 0) amounts[k++] = amounts[i];
        }
        assembly ("memory-safe") {
            mstore(amounts, k)
        }
    }

    function _exitOwn(uint256 lotId, Lot storage l, uint256 idx, uint256 minUsdtOut, Pool memory pool, address quote)
        private
        returns (uint256)
    {
        if (idx >= l.users.length || l.users[idx] != msg.sender || l.shares[idx] == 0) revert NotAllowed();
        uint256[] memory sold = new uint256[](l.users.length);
        sold[idx] = l.shares[idx];
        l.shares[idx] = 0;
        return _sellShares(lotId, l, sold, sold[idx], minUsdtOut, false, pool, quote);
    }

    /// @dev Tokens backing `shares` of `token` (virtual offset keeps a sliver behind, never more than owed).
    function _redeem(address token, uint256 shares) private view returns (uint256) {
        return Math.mulDiv(shares, _balance(token) + 1, totalShares[token] + VIRTUAL_SHARES);
    }

    function _sellShares(
        uint256 lotId,
        Lot storage l,
        uint256[] memory sold,
        uint256 total,
        uint256 minUsdtOut,
        bool emergency,
        Pool memory pool,
        address quote
    ) private returns (uint256 usdtOut) {
        address token = l.token;
        uint256 amount = _redeem(token, total);
        uint256 held = _balance(token);
        if (amount > held) amount = held;
        totalShares[token] -= total;
        l.open -= total;
        if (totalShares[token] == 0) amount = held; // last holders take the virtual sliver too
        if (amount != 0) _swap(pool, token, quote, amount);
        usdtOut = _allToUsdt(quote);
        if (usdtOut < minUsdtOut) revert MinOut(usdtOut);
        _payout(lotId, l.users, sold, total, usdtOut);
        emit Sold(lotId, token, total, amount, usdtOut, emergency);
    }

    /// @dev Convert every quote unit held to USDT; returns the USDT held for payout (claimables excluded).
    function _allToUsdt(address quote) private returns (uint256) {
        if (quote != USDT) {
            if (quote == NATIVE && address(this).balance != 0) IWBNB(WBNB).deposit{value: address(this).balance}();
            uint256 w = _balance(WBNB);
            if (w != 0 && _pairOut(w) != 0) _swap(_pairPool(), WBNB, USDT, w);
        }
        return _balance(USDT) - totalClaimable;
    }

    /// @dev Pay `usdt` pro rata to `weights`; the last weighted user takes the rounding remainder. A
    ///      transfer that fails is kept as claimable instead of reverting everyone's exit (audit L-1).
    function _payout(uint256 lotId, address[] storage users, uint256[] memory weights, uint256 total, uint256 usdt)
        private
        returns (uint256)
    {
        if (usdt == 0) return 0;
        uint256 left = usdt;
        uint256 last = _lastNonZero(weights);
        for (uint256 i; i < weights.length; ++i) {
            if (weights[i] == 0) continue;
            uint256 x = i == last ? left : Math.mulDiv(usdt, weights[i], total);
            left -= x;
            if (x != 0) _pay(lotId, users[i], x);
        }
        return usdt;
    }

    function _pay(uint256 lotId, address u, uint256 x) private {
        (bool ok, bytes memory ret) = USDT.call(abi.encodeCall(IERC20Like.transfer, (u, x)));
        if (ok && (ret.length == 0 || abi.decode(ret, (bool)))) {
            emit Paid(lotId, u, x);
        } else {
            claimable[u] += x;
            totalClaimable += x;
            emit PayoutDeferred(lotId, u, x);
        }
    }

    function _lastNonZero(uint256[] memory a) private pure returns (uint256 i) {
        i = a.length;
        while (i != 0) {
            if (a[--i] != 0) return i;
        }
    }

    function _pairPool() private view returns (Pool memory) {
        return Pool(Route.V2, USDT_WBNB_PAIR, 0, address(0), bytes32(0));
    }

    /// @dev USDT out for `wbnbIn` on the canonical pair (0 = too small to swap).
    function _pairOut(uint256 wbnbIn) private view returns (uint256) {
        (uint256 r0, uint256 r1,) = IV2Pair(USDT_WBNB_PAIR).getReserves();
        return WBNB < USDT ? _v2Out(wbnbIn, r0, r1) : _v2Out(wbnbIn, r1, r0);
    }
}
