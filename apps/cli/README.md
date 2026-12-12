# proofyr CLI (bounty posters)

Post a bounty on Proofyr: the reward is locked in the escrow and paid only to a solution that the
attested TEE arbiter verifies. If nobody wins, anyone can return it to you after the payout window.

```sh
npm install -g @proofyr/cli   # Node.js 22.18 or newer
proofyr init my-task          # example folder: task.json, description.md, workspace/, hidden/
# edit it, then:
proofyr check my-task --reward 5 --hours 48     # every check, nothing is sent
proofyr post  my-task --reward 5 --hours 48     # shows the plan
proofyr post  my-task --reward 5 --hours 48 --yes
```

Before anything is sent the CLI:

1. verifies the arbiter's TEE attestation and that the registry pins the same code (not revoked,
   active before your payout window closes);
2. seals `hidden/` to that arbiter's key, so only the arbiter can read your hidden tests;
3. asks the arbiter to accept the terms (image allowed, limits, hidden tests open);
4. checks the pilot cap, deadline bounds, pause state and your balance.

Only then it approves exactly the reward (never unlimited), creates the task and publishes the terms.
The terms are saved to `my-task/.proofyr-post.json` before funds move; `proofyr publish my-task` re-sends
them, and `proofyr cancel <id> --yes` returns the reward while nobody has committed.

## Environment

| Variable | Default |
|---|---|
| `PROOFYR_POSTER_KEY_FILE` | file holding your wallet private key (or `PROOFYR_POSTER_KEY`) |
| `PROOFYR_API_URL` | `https://proofyr.com/api` |
| `PROOFYR_RPC_URL` | `https://rpc.elysium.kinetiq.xyz` |
| `PROOFYR_CHAIN_ID` | `99901` (Elysium) |

The wallet needs USDC (canonical `0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65`) and a little HYPE for gas on Elysium.
