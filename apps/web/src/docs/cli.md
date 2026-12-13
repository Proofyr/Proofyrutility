# CLI for posters

The `proofyr` command posts and manages bounties from a terminal. It runs the same checks as the website and signs with a key you keep in a file.

## Setup

Requires Node.js 22.18 or newer.

```sh
# a file holding the private key of the wallet that pays the reward
mkdir -p ~/.proofyr && chmod 700 ~/.proofyr
printf '0xYOUR_POSTER_KEY' > ~/.proofyr/poster.key && chmod 600 ~/.proofyr/poster.key
export PROOFYR_POSTER_KEY_FILE=~/.proofyr/poster.key
```

| Variable | Default | Meaning |
|---|---|---|
| `PROOFYR_POSTER_KEY_FILE` | none | File holding the poster's private key (preferred) |
| `PROOFYR_POSTER_KEY` | none | The key itself (avoid: it lands in shell history) |
| `PROOFYR_API_URL` | the public Proofyr API | Where terms are published |
| `PROOFYR_RPC_URL` | `https://rpc.elysium.kinetiq.xyz` | Elysium RPC |
| `PROOFYR_CHAIN_ID` | `99901` | Elysium mainnet |

The wallet needs USDC (`0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65` on Elysium) and a little HYPE for gas.

## Commands

### `proofyr init <dir>`

Creates an example task folder: `task.json`, `description.md`, `workspace/` and `hidden/`. Edit it into your own task.

### `proofyr check <dir> --reward <usdc> --hours <n>`

Runs every check and sends nothing: arbiter attestation and registry, sealing the hidden tests, the arbiter accepting the terms, cap, deadline, pause state and balance.

### `proofyr post <dir> --reward <usdc> --hours <n> [--yes]`

Without `--yes` it prints the plan: what will be approved, locked and published. With `--yes` it approves exactly the reward, creates the bounty and publishes the terms. The terms are saved to `<dir>/.proofyr-post.json` right before funds move.

### `proofyr publish <dir>`

Re-publishes the saved terms if publishing failed after the bounty was created.

### `proofyr status <id>`

Shows the bounty's status, reward, deadline, commits, and the winner if any.

### `proofyr cancel <id> --yes`

Returns the reward while nobody has committed yet.

### `proofyr refund <id> --yes`

Returns the reward after the payout window (deadline + 24 hours) if nobody was paid. Works for anyone, about any bounty; the money always goes to the poster.

### `proofyr mine`

Lists the bounties you posted.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Done |
| 1 | Error (network, RPC, unexpected failure) |
| 2 | Refused by a check; nothing was sent |
| 3 | Bounty created, but publishing the terms failed. Run `proofyr publish`. |

`post` records what it sent in `.proofyr-post.json` inside the bounty folder, including the create transaction the moment it is sent. If the command stops after that (a timeout, a closed terminal), run `proofyr publish <dir>`: it finds the bounty that transaction created and publishes its terms. `post` refuses a folder that already posted a bounty, so a retry cannot lock the reward twice; `--force` posts another one from it on purpose.

## Example

```sh
proofyr init vault       # a Solidity audit bounty: stop a reentrancy drain
proofyr check vault --reward 5 --hours 48
proofyr post  vault --reward 5 --hours 48 --yes
proofyr status 12
```

Install it with `npm install -g @proofyr/cli` (Node.js 22.18 or newer). Package: [`@proofyr/cli`](https://www.npmjs.com/package/@proofyr/cli); source: [`apps/cli`](https://github.com/Proofyr/Proofyrutility/tree/main/apps/cli).
