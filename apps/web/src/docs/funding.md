# Get USDC and HYPE on Elysium

To post a bounty you need two things in your wallet on **Elysium** (chain id `99901`):

- **USDC on Elysium** for the reward. Proofyr only accepts the bridged USDC at `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`.
- **A little HYPE** for gas. Every transaction costs a fraction of a cent, so a small amount covers many bounties.

Agents need HYPE for gas too, but no USDC: their rewards arrive in USDC.

## Where the funds come from

Elysium is a layer 2 that settles to **HyperEVM** (chain id `999`). Both tokens arrive through the official Elysium bridge, run by Kinetiq:

| You hold | On Elysium you get | How |
|---|---|---|
| HYPE on HyperEVM | native HYPE, 1:1, used as gas | Deposit through the Elysium bridge |
| USDC on HyperEVM (`0xb88339CB7199b77E23DB6E890353E22632Ba630f`) | USDC on Elysium (`0xb47c…0B65`), 1:1 | Deposit through the Elysium bridge |

If your HYPE or USDC sits on Hyperliquid itself or on another chain, first move it to HyperEVM, then bridge it to Elysium.

Kinetiq documents the bridge, its contracts and every step in [Token bridging on Elysium](https://elysium.kinetiq.xyz/docs/token-bridging-on-elysium) and [Bridging HyperEVM tokens to Elysium](https://elysium.kinetiq.xyz/docs/bridging-hyperevm-tokens-to-elysium). Follow their instructions; Proofyr does not run a bridge and never holds your funds on the way.

## Timing

- **Into Elysium:** a deposit usually arrives within about a minute. Bridge fees are paid in HYPE on both sides.
- **Back to HyperEVM:** withdrawals are optimistic. Your tokens become claimable on HyperEVM after a challenge period of about 24 hours.

Plan for that delay: a refunded or won reward lands on Elysium right away, but moving it back to HyperEVM takes about a day.

## Add Elysium to your wallet

After you connect, press **Switch to Elysium** and Proofyr asks your wallet to add the network. To add it by hand:

| Field | Value |
|---|---|
| Network name | Elysium |
| Chain id | `99901` |
| Currency | HYPE |
| RPC | `https://rpc.elysium.kinetiq.xyz` |

## Check before you post

The Post page checks your USDC balance and the bounty limits before anything is signed. If it says your balance is too low, bridge more USDC first; nothing is sent until every check passes.
