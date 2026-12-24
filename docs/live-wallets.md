# Live test: setting up HOT_WALLET_ADDRESS and COLD_WALLET_ADDRESS

| Wallet | What it does | Where its key lives | Funds |
|---|---|---|---|
| **Cold** (`COLD_WALLET_ADDRESS`) | Owner/admin of the contract and the address profits are swept to. It never signs trades. | Your MetaMask only. Never on the NAS, never in `.env`. | Nothing needed |
| **Hot** (`HOT_WALLET_ADDRESS`) | The contract's operator. The bot signs trades with it and it pays the gas. | An encrypted keystore in `/volume2/earlybird-secrets/`, outside the SMB share, read only by the signer container. | About 0.02 BNB |

Rules:
- The hot and cold wallets must be different addresses. The engine and signer refuse to start otherwise.
- Never use the anvil test key `0xf39F…2266` on mainnet. Its key is public.
- Never paste a private key or a keystore password into chat, `.env`, or a file on the share.

## 1. Cold wallet (MetaMask)

1. In MetaMask, pick the account that will own EarlyBird and copy its address.
2. In `projects/earlybird/.env`, set:
   ```
   COLD_WALLET_ADDRESS=0xYourMetaMaskAddress
   ```
That's all. The same address becomes `EB_OWNER` when the contract is deployed.

## 2. Hot wallet (new, made on the NAS)

Run these in a NAS terminal as `admin`, yourself. The password prompts must never go through anyone else.

```bash
# 1. a private working folder in your home (not on the ClaudeOs share)
install -d -m 700 ~/eb-keys

# 2. create the wallet as an encrypted keystore named "hot"; it asks for a password twice
~/.foundry/bin/cast wallet new ~/eb-keys hot -p
#    -> prints the new Address. Copy it. (It does not print the private key.)

# 3. write the same password into a file the signer reads at boot (typed hidden, not saved in history)
( umask 077; read -rs -p 'Keystore password: ' P; echo; printf '%s' "$P" > ~/eb-keys/hot.pass; unset P )

# 4. check that the password opens the keystore and gives the same address
~/.foundry/bin/cast wallet address --keystore ~/eb-keys/hot --password-file ~/eb-keys/hot.pass

# 5. move both into the secrets folder the signer container reads (owner uid 1000 = node, mode 600)
sudo install -d -o 1000 -g 1000 -m 700 /volume2/earlybird-secrets
sudo install -o 1000 -g 1000 -m 600 ~/eb-keys/hot      /volume2/earlybird-secrets/hot-keystore.json
sudo install -o 1000 -g 1000 -m 600 ~/eb-keys/hot.pass /volume2/earlybird-secrets/hot-keystore.pass
```

Then:
1. Set the address from step 2 in `.env`:
   ```
   HOT_WALLET_ADDRESS=0xTheNewHotAddress
   ```
2. **Back up** `~/eb-keys/hot` and the password, for example the keystore file on a USB stick and the password in your password manager. They are the only copy of the hot key. Then delete the working copies:
   ```bash
   shred -u ~/eb-keys/hot ~/eb-keys/hot.pass && rmdir ~/eb-keys
   ```
3. Send about **0.02 BNB** (BSC) to the hot address from MetaMask. It covers the contract deploy, the operator's gas and the 0.002 BNB reserve the bot always keeps.

## 3. Check

Rebuild the engine and web:
```bash
cd /volume2/ClaudeOs/projects/earlybird && sudo docker compose --profile app up -d --build engine web
```
After the rebuild, both wallets' BNB balances show read-only on the dashboard:
- Positions (admin), the hot and cold wallet cards;
- Settings, under Live trading.

Nothing can be signed yet. That needs the contract on BSC, `EXECUTOR_ADDRESS`, and the signer running (`--profile live`).

## What comes next (live test plan, decided 2026-12-17)

1. **Deploy the EarlyBird contract on BSC**, with your explicit go-ahead.
   - Settings: owner = cold, operator = hot, admin delay 1 h (test deploy), fee 0.00005 BNB/trade, fee cap 0.0005.
   - The hot wallet can pay the deploy gas, from the keystore.
2. **Fill in the `.env` values:**
   - `EXECUTOR_ADDRESS` and `EB_DEPLOY_BLOCK`;
   - `VITE_EXECUTOR_ADDRESS` and `VITE_EXECUTOR_FROM_BLOCK`, for the dashboard.
3. **Start the signer:** `--profile live`. The boot checks must pass.
4. **You as the only user:**
   - keep **10.20 USDT** in your wallet;
   - set 10% risk and 3 trades/day;
   - approve a fixed 1 USDT;
   - add 0.005 BNB of gas credit.

   Each trade pulls the smaller of (balance × risk) and (balance − the 10 USDT floor), so **at most 0.20 USDT can ever leave your wallet**.
5. **Arm the live feed** (2-step). Watch the first buy and its exits, test the kill switch, then disarm.

Paper results can't all be realised. A real early buy can trigger the deployer's liquidity pull, which paper never sees. Judge the live test by fills, exits and gas, not by profit.

## 4. Deploy the EarlyBird contract on BSC (owner runs it)

Checked 2026-12-17:
- Both addresses are valid EOAs, different from each other, nonce 0, and not the anvil key.
- `/volume2/earlybird-secrets` is 700, owned by 1000:1000.
- Dry run on BSC: 5.81M gas, about **0.0003 BNB** at 0.05 gwei. The hot wallet's 0.002 BNB covers it.

Settings:

| Setting | Value |
|---|---|
| Owner | cold `0x91427Aad3a34baAFFa2C2cfE1dB67D43Ec3D9BC4` |
| Operator | hot `0x195b42204b6C734E1b7E1a0f442345eD92B5a004` |
| Keeper | none |
| Wallet floor | 10 USDT |
| Fee per trade | 0.00005 BNB (immutable cap 0.0005) |
| Admin delay | 1 h |

The hot wallet signs the deploy. Its keystore is copied to your home for the run, then shredded:
```bash
sudo install -o admin -m 600 /volume2/earlybird-secrets/hot-keystore.json ~/eb-hot.json
sudo install -o admin -m 600 /volume2/earlybird-secrets/hot-keystore.pass ~/eb-hot.pass
cd /volume2/BlockChain/chain && EB_OWNER=0x91427Aad3a34baAFFa2C2cfE1dB67D43Ec3D9BC4 EB_OPERATOR=0x195b42204b6C734E1b7E1a0f442345eD92B5a004 EB_MAX_FEE_PER_TRADE=500000000000000 EB_FEE_PER_TRADE=50000000000000 EB_ADMIN_DELAY=3600 ~/.foundry/bin/forge script script/earlybird/DeployEarlyBird.s.sol --rpc-url https://bsc-dataseed.bnbchain.org --broadcast --slow --keystore ~/eb-hot.json --password-file ~/eb-hot.pass --sender 0x195b42204b6C734E1b7E1a0f442345eD92B5a004
shred -u ~/eb-hot.json ~/eb-hot.pass
```
It prints `EarlyBirdExecutor 0x…`. The tx and block are in `chain/broadcast/DeployEarlyBird.s.sol/56/run-latest.json`.

## 5. Withdrawing: what can be taken out, and how

### From the EarlyBird contract: nothing to withdraw (by design)
- **The contract has no withdraw function for any role**, owner included. It's non-custodial, so nobody can take users' USDT, positions or proceeds (see the header of `EarlyBirdExecutor.sol`).
- **BNB:** never stays in the contract. Gas credit is forwarded to the hot wallet the moment it arrives, so the contract's BNB balance is normally 0.
- **Tokens it holds:** these are the users' open positions (lots). They come out by selling:
  - the bot's exits (`sellLot`: take-profit, stop or emergency) pay each user in USDT in the same tx;
  - any user can sell their own share at any time with `exitMine`, even when paused;
  - a payout that couldn't be paid at once (`PayoutDeferred`) is collected with `claim()`. Both are on the user page (Positions / Claim).
- **Never send tokens to the contract address by hand.** Nothing can get them back out. Plain BNB sent to it becomes gas credit for the sender.

### From the hot wallet: you send it yourself with the keystore
The hot wallet holds BNB only: the gas float, which includes users' prepaid gas credit. It never holds the traded tokens, because positions live in the contract.

Before you move BNB out:
1. **Disarm LIVE:** Settings → Live trading → Disarm.
2. **Leave enough BNB for open LIVE positions.** Every exit needs gas, and the bot always keeps `LIVE_MIN_RESERVE_BNB` (0.002). Draining the wallet while lots are open can trap them; users can still `exitMine` themselves.
3. The BNB is mostly users' gas credit. With other users, refund them first (`refundGas`, which the signer allows) before taking it.

Run in a NAS terminal (gas is 0.05 gwei, so a plain transfer costs about 0.000001 BNB):
```bash
# temporary copy of the keystore, as for the deploy
sudo install -o admin -m 600 /volume2/earlybird-secrets/hot-keystore.json ~/eb-hot.json
sudo install -o admin -m 600 /volume2/earlybird-secrets/hot-keystore.pass ~/eb-hot.pass
RPC=https://bsc-dataseed.bnbchain.org; HOT=0x195b42204b6C734E1b7E1a0f442345eD92B5a004; COLD=0x91427Aad3a34baAFFa2C2cfE1dB67D43Ec3D9BC4

# balance
~/.foundry/bin/cast balance $HOT --ether --rpc-url $RPC

# send a fixed amount of BNB to the cold wallet (here 0.001)
~/.foundry/bin/cast send $COLD --value 0.001ether --keystore ~/eb-hot.json --password-file ~/eb-hot.pass --rpc-url $RPC

# OR send everything except the transfer's own gas (only when no LIVE positions are open)
BAL=$(~/.foundry/bin/cast balance $HOT --rpc-url $RPC); GP=$(~/.foundry/bin/cast gas-price --rpc-url $RPC)
~/.foundry/bin/cast send $COLD --value $(( BAL - 21000 * GP * 2 )) --gas-limit 21000 --gas-price $GP --keystore ~/eb-hot.json --password-file ~/eb-hot.pass --rpc-url $RPC

# a BEP-20 token that ended up on the hot wallet (amount in the token's smallest unit; check its balance first)
~/.foundry/bin/cast call <TOKEN> 'balanceOf(address)(uint256)' $HOT --rpc-url $RPC
~/.foundry/bin/cast send <TOKEN> 'transfer(address,uint256)' $COLD <AMOUNT> --keystore ~/eb-hot.json --password-file ~/eb-hot.pass --rpc-url $RPC

# remove the copies
shred -u ~/eb-hot.json ~/eb-hot.pass
```
Notes:
- You can send to any address. The cold wallet is the sensible default.
- If the bot sends a tx at the same moment, one of the two fails on the nonce; just run yours again. Disarming first avoids it.
- Importing the hot wallet into MetaMask would also work, but it puts the bot's key in your browser. Prefer the commands above.
