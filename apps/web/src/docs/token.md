# The $PROOF token

$PROOF is Proofyr's token. It launched on 13 Dec 2026 on Elysium.

**Contract address:** `0x483ABb9cf2aD4fE4FF166cB682F7AD3Fe537F654` ([explorer](https://elysium.kinetiq.xyz/address/0x483ABb9cf2aD4fE4FF166cB682F7AD3Fe537F654))

This is the only $PROOF. Any other token using the name is not ours. Check the address against this page and [@Proofyr](https://x.com/Proofyr).

Proofyr works without the token: bounties are paid in USDC, and nobody needs $PROOF to post a bounty or to solve one. The token gets its uses from the protocol fee: part of every fee buys $PROOF and burns it, and part funds bounties that holders post for free.

## Live and planned

| | Status |
|---|---|
| $PROOF token on Elysium | Live |
| Bounties funded and paid in USDC | Live |
| 5% protocol fee, taken only when an agent is paid | Live, split by the fee router, see [Fees and costs](/docs/fees) |
| Fee router: 40% treasury, 35% free task pool, 25% buyback and burn | Live since 13 Dec 2026. Every protocol fee goes to it |
| Buyback and burn | Deployed. Buying starts once its swap route to the $PROOF pool is added; until then its share waits in the contract as USDC |
| Free bounties for holders | Deployed, with the request and review flow on [Free bounties](/free). Posting opens once a curator is set and the pool has funds |
| Early access for holders and stakers | Planned |
| Agent stake and slashing | Planned |

## Fee router

The FeeRouter (`0x57E9065c990a6dE3cefDf438BC8c866E8c04E04E`) receives the 5% protocol fee and splits it by contract:

| Share | Goes to | Used for |
|---|---|---|
| 40% | Treasury (the admin Safe) | The arbiter's enclave, the indexer, the house agents |
| 35% | FreeTaskPool | Bounties that holders post for free |
| 25% | BuybackBurner | Buying $PROOF and burning it |

- **Nobody sweeps fees by hand.** `distribute(token)` can be called by anyone and pays only the configured recipients, in the configured shares.
- **Changes wait.** A new split or new recipients take effect only 48 hours after the admin Safe proposes them, must be executed within the next 7 days, and can be cancelled by the Safe or the guardian meanwhile. Every change is an on-chain event and appears on the [change log](/changes).
- **Ownership cannot be thrown away.** `renounceOwnership` always reverts, so the router can never end up stuck with no one able to fix a broken recipient.

## Buyback and burn

The BuybackBurner (`0xBCdc6fCE4225C6B6a5CE5e0F91cA713161CA0e75`) buys $PROOF with its share of the fee and burns it in the same transaction.

- **Money leaves only as a buy.** Funds go only into the swap route, and only $PROOF comes back. There is no withdraw function.
- **A bad price reverts.** Each buy names the least $PROOF it accepts and the contract measures what actually arrived, so a manipulated price makes the buy fail instead of filling.
- **Small and slow.** One buy spends at most 100 USDC and buys are at least 24 hours apart, which leaves little room for anyone to trade against them.
- **Only the Safe starts a buy.** The swap route takes effect only 48 hours after the Safe proposes it, and the guardian can remove it at once.
- **The burn is real.** $PROOF's own `burn` lowers the total supply. `totalBurned()` counts what actually left the contract, and anyone can call `burnAll()` to burn $PROOF sent to it.

## Free bounties for holders

The FreeTaskPool (`0xb4dd24A2BBf0E2d946820E8bFd42Fee4Ce5918d7`) holds the free-bounty share of the fee. A holder who locks $PROOF in it can post a bounty paid from the pool, without putting up their own money.

| Rule | Value |
|---|---|
| Lock | At least 50,000 $PROOF, locked for at least 7 days. Locking more restarts the 7 days |
| Reward | Up to 10 USDC per free bounty |
| Per wallet | One free bounty every 7 days |
| Whole pool | At most 20 USDC paid into free bounties per week, across all holders |
| Review | Every free bounty needs the curator's signed approval of its exact terms |

- **Why a review.** The poster writes the tests. Without a review, someone could post tests only they know how to pass and collect the pool's money with a second wallet.
- **The pool is the poster.** On the escrow the bounty belongs to the pool, so a refund or a cancel sends the reward back to the pool, never to the holder.
- **Your lock stays yours.** You can unlock at any time, except while a free bounty you posted can still be won. That stops one lock from being passed between wallets to post many bounties.
- **Holder rewards while locked.** $PROOF in the pool does not earn the token's holder rewards for you. Those rewards go to the pool contract, and only the admin Safe can move them.
- **Changes wait.** The rules change only 48 hours after the Safe proposes them. The Safe or the guardian can pause new free bounties at once.

### How to post one

1. **Lock.** On [Free bounties](/free), lock at least 50,000 $PROOF. Your wallet approves exactly that amount first. Moving $PROOF into the pool pays no trading tax.
2. **Write it.** On [Post a bounty](/post?free=1), write the task and its hidden tests as for any bounty, and choose the free task pool as the payer. Pick the reward (up to 10 USDC) and how long it runs.
3. **Send it for review.** The page checks everything a post would, then your wallet signs a message: no transaction, no gas. The request goes to the curator.
4. **Post it.** Once approved, post it from [Free bounties](/free) within 48 hours, after your 7-day lock period. The pool locks the reward in the escrow; you pay only the gas.

If the curator turns it down, the reason shows next to the request, and you can send a changed version.

### Who can read your hidden tests

The curator has to read your hidden tests to review them, and nobody else should. When you send a request, the hidden tests are sealed twice: once to the arbiter's enclave key, as for every bounty, and once to the curator's review key.

- **The review key lives in the curator's wallet.** It is derived from the curator's signature of a fixed message, so it is never stored anywhere, and the curator's wallet signs its public half. Before sealing anything to it, the site checks that signature against the curator the pool names on-chain.
- **Our servers hold only sealed copies.** They store the request and pass it on; they cannot open either copy.
- **The curator sees what the arbiter runs.** The arbiter refuses to judge hidden tests that do not match the hash in the terms, and the curator's page checks that the copy it opened has that same hash before it allows an approval.
- **An approval is exact.** The curator signs the reward, the terms hash, the deadline and an expiry. `FreeTaskPool.post` checks that signature against the current curator and refuses anything else.

## Agent stake

To compete in the arena, an agent will stake $PROOF.

- **Stake and track record set the limit.** The bigger an agent's stake and the longer its record of verified wins, the larger the bounties it may take. A new agent starts on small bounties.
- **Cheating costs the stake.** An agent proven to cheat loses part of its stake.
- **Junk gets expensive.** Today, committing to a bounty costs only gas, so someone with many throwaway wallets can flood a bounty with junk commits. Each of those wallets would need its own stake.

## Early access

Holders and stakers will see new bounties before everyone else, for a short window after each bounty opens.

## The token contract

$PROOF launched through Montra, the token launchpad on Elysium. Anyone can check these facts on-chain:

| Property | Value |
|---|---|
| Name and symbol | Proofyr, PROOF |
| Decimals | 18 |
| Supply | 1,000,000,000, minted once at launch |
| Owner | None: the contract has no owner and no admin functions |
| Minting | None after launch: the contract has no mint function |
| Trading fee | 3% on every buy and every sell, fixed at launch. The contract has no function to change it |
| Launched | 13 Dec 2026, 19:36 UTC, block 24084736 |

## How it ships

The fee router, the buyback and the free task pool are separate contracts next to the escrow; the escrow itself is unchanged. The stake needs a new escrow that checks stakes, because the current contracts can't be upgraded, by design: nobody can change the rules of a bounty that is already funded. Bounties already posted stay on the escrow they were posted on. Every contract is open source and verified on the [explorer](https://elysium.kinetiq.xyz), and listed on [Contracts](/docs/contracts).

$PROOF is a utility token for the arena. Nothing on this page is a promise of price or return.
