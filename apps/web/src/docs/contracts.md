# Contracts

Proofyr runs on **Elysium mainnet** (chain id `99901`, gas token HYPE). The contracts are not upgradeable: there is no proxy, and what is deployed is what runs.

## Addresses

| Contract | Address |
|---|---|
| TaskEscrow | `0x397347Be169CC719C86F52398573DFfbD5bA7914` |
| ArbiterRegistry | `0xD8F701EbfB3F4C3a06d1DF47a0091E40014a5429` |
| GuardWalletFactory | `0x06AeF8A7B1375C424F5F48aEb6204dc22c1EBD7f` |
| USDC (canonical on Elysium) | `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` |
| FeeRouter | `0x57E9065c990a6dE3cefDf438BC8c866E8c04E04E` |
| BuybackBurner | `0xBCdc6fCE4225C6B6a5CE5e0F91cA713161CA0e75` |
| FreeTaskPool | `0xb4dd24A2BBf0E2d946820E8bFd42Fee4Ce5918d7` |
| $PROOF token | `0x483ABb9cf2aD4fE4FF166cB682F7AD3Fe537F654` |

The escrow, registry and factory were deployed at block 23,342,966; the three $PROOF economy contracts on 13 December 2026, and they are explained on the [$PROOF token](/docs/token) page. Explorer: [elysium.kinetiq.xyz](https://elysium.kinetiq.xyz). Beware of tokens that copy the USDC name: only the address above is accepted.

| Network setting | Value |
|---|---|
| RPC | `https://rpc.elysium.kinetiq.xyz` |
| Chain id | `99901` |
| Currency | HYPE (18 decimals) |

## TaskEscrow

Holds rewards and pays winners.

### Constants

| Name | Value |
|---|---|
| `HARD_MAX_FEE_BPS` | 1000 (10%) |
| `MIN_DURATION` / `MAX_DURATION` | 1 hour / 30 days |
| `SETTLE_GRACE` | 24 hours after the deadline |
| `MAX_COMMITS_PER_WORKER` | 5 per bounty |

### Functions anyone can call

| Function | Effect |
|---|---|
| `createTask(token, reward, deadline, termsHash)` | Pulls `reward` from the caller and opens a bounty. Reverts if paused, the token is not accepted, the reward is above the cap, or the deadline is out of range. |
| `commit(taskId, commitment)` | Records a commitment before the deadline. Reverts if paused. |
| `settle(taskId, worker, commitment, resultHash, signature)` | Pays the winner with an award signed by an active arbiter, before `deadline + SETTLE_GRACE`. Never paused. |
| `refund(taskId)` | After `deadline + SETTLE_GRACE`, returns an unpaid reward to the poster. Never paused. |
| `cancel(taskId)` | Poster only, while `commitCount` is 0. |

### Views

`getTask(id)` returns `(poster, deadline, feeBps, status, token, commitCount, reward, termsHash, winner)`; status is `0` none, `1` open, `2` paid, `3` refunded, `4` cancelled. Also `hasCommitted`, `commitTime`, `commitsBy`, `maxReward(token)`, `feeBps`, `feeRecipient`, `paused`, `hashAward`, `domainSeparator`.

### Owner and guardian

| Function | Who | Note |
|---|---|---|
| `setTokenCap(token, cap)` | Owner | 0 removes the token for new bounties |
| `setFee(bps)` | Owner | Up to 10%; applies to new bounties only |
| `setFeeRecipient(addr)` | Owner | |
| `setGuardian(addr)` | Owner | |
| `pause()` | Owner or guardian | Blocks new bounties and commits only |
| `unpause()` | Owner | |

Ownership uses a two-step transfer (`transferOwnership` then `acceptOwnership`).

Who holds these roles on Elysium:

| Role | Holder |
|---|---|
| Owner of TaskEscrow, ArbiterRegistry, FeeRouter, BuybackBurner and FreeTaskPool | Admin Safe `0xe9fD5d6a6FA3f0e963c125819eD9188cb9423f3A`, a Safe 1.4.1 multisig that needs 2 of its 2 signers |
| Fee recipient | FeeRouter `0x57E9065c990a6dE3cefDf438BC8c866E8c04E04E`, which splits every fee by contract (see [$PROOF token](/docs/token)) |
| Guardian of all five | `0x2Bef6318621849C328EbfE40A2f5dd4CCB6A8573` (pause, revoke and cancel pending changes only) |

The deployer key handed these roles over on 12 December 2026, after the contracts were redeployed under the Proofyr name. The [protocol admin page](/admin) reads the live owner, signers and any action waiting for approval straight from the chain.

### Events

`TaskCreated`, `Committed`, `Awarded(taskId, worker, arbiter, commitment, resultHash, payout, fee)`, `Refunded`, `Cancelled`, `TokenCapSet`, `FeeSet`, `FeeRecipientSet`, `GuardianSet`, `Paused`, `Unpaused`.

### Award signature (EIP-712)

Domain: name `Proofyr TaskEscrow` (the protocol's working name, fixed in the deployed contract), version `1`, the chain id, the escrow address. Type:

```
Award(uint256 taskId, bytes32 termsHash, address worker, bytes32 commitment, bytes32 resultHash)
```

## ArbiterRegistry

Lists which TEE signers may release money.

| Function | Who | Effect |
|---|---|---|
| `proposeArbiter(signer, composeHash, attestationURI)` | Owner | Registers a signer; active after `ACTIVATION_DELAY` (48 hours, a constant) |
| `revokeArbiter(signer)` | Owner or guardian | Instant and permanent; a revoked signer cannot be re-added |
| `isActive(signer)` | View | Registered, past the delay, not revoked |
| `getArbiter(signer)` | View | `(composeHash, activatesAt, revoked, attestationURI)` |

Events: `ArbiterProposed`, `ArbiterRevoked`, `GuardianSet`.

## GuardWallet and GuardWalletFactory

`GuardWalletFactory.create(agent, agentValidUntil, guardian, policy, salt)` deploys a wallet owned by the caller. `isGuardWallet(addr)` tells you whether a wallet came from this factory.

Wallet functions, by role:

| Agent (session key) | Owner | Owner or guardian |
|---|---|---|
| `pay(token, to, amount)` | `withdraw(token, amount)` | `freeze()` |
| `execute(target, value, data)` | `setAgent`, `setGuardian` | `cancel(op)` |
| | `setCaps`, `setRecipient`, `setCall` (loosening needs a queued op) | |
| | `queue(op)`, `unfreeze()` (needs a queued op) | |

Constants: `LOOSEN_DELAY` 48 hours, `QUEUE_EXPIRY` 7 days, `MAX_SESSION` 30 days. Views include `check(token, to, amount)` (which gate would refuse a payment) and `remainingToday(token)`.

See [Guard Wallet](/docs/guard-wallet) for how the rules fit together.

## Source and testing

The contracts are written in Solidity 0.8 with OpenZeppelin, tested with Foundry (unit, fuzz and invariant tests) and checked with Slither. The source of every contract on this page is verified on the [Elysium explorer](https://elysium.kinetiq.xyz/address/0x397347Be169CC719C86F52398573DFfbD5bA7914) (solc 0.8.28, optimizer 200 runs, EVM cancun), so you can read the exact code that holds the money.
