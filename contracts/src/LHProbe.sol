// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.38;

import {LHSwap, IWBNB} from "./LHSwap.sol";

/*
 * LHProbe — SIMULATION ONLY. Never deployed, never funded.
 *
 * The risk engine (Phase 4) places this runtime code at a throwaway address through an eth_call
 * state override, gives it a BNB balance, and calls probe(). It buys, tries a plain transfer, and
 * sells, and RETURNS the measurements instead of reverting, so one call yields a full verdict:
 * buy tax, sell tax, round-trip loss, gas per leg, and where/why it failed.
 *
 * Runtime code with the immutables baked in: eth_call the creation code + constructor args with
 * no `to` and take the returned bytes (one call at engine boot).
 *
 * Limits: one tx, one block. Delayed traps (tax switched on later, same-block anti-bot, holder
 * caps that only bite above our size) need the position manager's per-block watchers.
 */
contract LHProbe is LHSwap {
    enum Stage {
        OK,
        BUY_FAILED,
        SELL_FAILED,
        NOTHING_TO_SELL
    }

    struct ProbeParams {
        Pool pool;
        address token;
        address quote; // WBNB or address(0) for native; funded from msg.value
        uint256 amountIn;
        uint16 sellBps; // share of received tokens to sell back (10_000 = all)
    }

    struct ProbeResult {
        Stage stage;
        bytes reason; // revert data of the failing leg
        uint256 buyQuoted;
        uint256 buyReceived;
        uint256 buyTaxBps;
        uint256 buyGas;
        bool transferOk; // a 1-wei-ish wallet-to-wallet transfer worked
        uint256 sellAmount;
        uint256 sellIdeal;
        uint256 sellReceived;
        uint256 sellTaxBps;
        uint256 roundTripBps;
        uint256 sellGas;
    }

    error OnlySelf();
    error SimulationOnly();

    // a plain address no token would exempt from fees (unlike 0xdead or the zero address)
    address private constant PROBE_SINK = address(uint160(uint256(keccak256("launchhunter.probe.sink"))));

    constructor(
        address wbnb,
        address v2Factory,
        bytes32 v2InitHash,
        address v3Deployer,
        bytes32 v3InitHash,
        address infVault,
        address infClManager
    ) LHSwap(wbnb, v2Factory, v2InitHash, v3Deployer, v3InitHash, infVault, infClManager) {}

    /// @dev eth_call only (from = 0x0). Unusable on-chain even if someone deploys it.
    function probe(ProbeParams calldata p) external payable returns (ProbeResult memory r) {
        if (msg.sender != address(0)) revert SimulationOnly();
        if (p.quote == WBNB) IWBNB(WBNB).deposit{value: p.amountIn}();

        uint256 g = gasleft();
        try this.leg(p.pool, p.quote, p.token, p.amountIn) returns (SwapOut memory b) {
            r.buyGas = g - gasleft();
            r.buyQuoted = b.quoted;
            r.buyReceived = b.received;
            r.buyTaxBps = _bps(b.quoted, b.received);
        } catch (bytes memory why) {
            r.stage = Stage.BUY_FAILED;
            r.reason = why;
            return r;
        }

        // keep 1/1000 back for the transfer check, sell the requested share of the rest
        uint256 keep = r.buyReceived / 1000;
        try this.xfer(p.token, PROBE_SINK, keep) {
            r.transferOk = true;
        } catch {}

        r.sellAmount = ((r.buyReceived - keep) * p.sellBps) / 10_000;
        if (r.sellAmount == 0) {
            r.stage = Stage.NOTHING_TO_SELL;
            return r;
        }
        g = gasleft();
        try this.leg(p.pool, p.token, p.quote, r.sellAmount) returns (SwapOut memory s) {
            r.sellGas = g - gasleft();
            r.sellIdeal = s.ideal;
            r.sellReceived = s.received;
            r.sellTaxBps = _bps(s.ideal, s.received);
            r.roundTripBps = _bps((p.amountIn * r.sellAmount) / r.buyReceived, s.received);
        } catch (bytes memory why) {
            r.stage = Stage.SELL_FAILED;
            r.reason = why;
        }
    }

    /// @dev One swap leg, external so a revert can be caught. Self-calls only.
    function leg(Pool calldata pool, address tokenIn, address tokenOut, uint256 amountIn) external returns (SwapOut memory) {
        if (msg.sender != address(this)) revert OnlySelf();
        return _swap(pool, tokenIn, tokenOut, amountIn);
    }

    function xfer(address token, address to, uint256 amount) external {
        if (msg.sender != address(this)) revert OnlySelf();
        if (amount != 0) _transfer(token, to, amount);
    }
}
