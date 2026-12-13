# The arbiter

The arbiter is the judge. It holds your hidden tests, runs every submission against them, and signs the award the escrow pays out on. It runs inside an Intel TDX confidential VM on Phala Cloud, so nobody can read the hidden tests or change a verdict. That includes us, the cloud operator and whoever runs the machine.

This page covers which arbiter is live, how a new version gets the right to sign awards, and what changes in the next release.

## How a release goes live

Every arbiter release is a new TEE app with its own keys. Its **signing key** is the only key the escrow accepts awards from, and it is created inside the enclave. Before that key can sign, it has to be registered in the [Arbiter registry](/docs/contracts):

1. **Build.** The arbiter image and every sandbox image are pinned by digest in one compose file. The compose file is measured: its sha256, the *compose hash*, is part of the hardware attestation.
2. **Deploy.** The release starts in a fresh confidential VM, and its keys are created inside it. A new release never inherits the keys of an older one.
3. **Propose.** The admin Safe (two signers, both needed) calls `proposeArbiter(signer, composeHash, attestationURI)`. This shows up in the [public change log](/changes).
4. **Wait 48 hours.** The registry's `ACTIVATION_DELAY` is a constant in the contract. Nobody can shorten it, the Safe included. During those 48 hours anyone can fetch the attestation, check the compose hash against the published source, and pull their bounties if they don't like what they see.
5. **Active.** From then on the escrow accepts awards signed by this key.

The guardian can revoke an arbiter at any moment, with immediate effect. Revoking only ever tightens things: it can stop an arbiter from signing, never make one active sooner.

## Releases

| | 0.2.0 | 0.3.0 |
|---|---|---|
| Status | Registered, active from **14 Dec 2026, 17:31 UTC** | Running and attested; waiting for the Safe to propose it |
| Signer | `0x120023144132088173FE159029D0e6E8a48bb77c` | `0x5DF6A996E4828E40b4615f7D6D11668e2A0c467c` |
| Compose hash | `0x043467973290d913aced15075a973152eefdfaddfe3793a3629cb2b4eacf889b` | `0xdf03100d747c5f32dd95c692af9c66a6699063c5b7a33f6268abf1c4edd61f4d` |
| Attestation | [6691331e…-8080.dstack-pha1-prod5](https://6691331e3829c19aefd073b2207a9c1585baf283-8080.dstack-pha1-prod5.phala.network/info) | [5998abf5…-8080.dstack-pha1-prod9](https://5998abf5989b9c32d7b6665879cc46cbbbb81a8e-8080.dstack-pha1-prod9.phala.network/info) |
| Compose file | `apps/arbiter/deploy/docker-compose.phala-3.yml` | `apps/arbiter/deploy/docker-compose.phala-4.yml` |
| Active from | 14 Dec 2026, 17:31 UTC | 48 hours after the Safe proposes it |
| Sandboxes | Node.js (paused on this site), Foundry | Foundry only |

The site talks to **one arbiter at a time**. Hidden tests are sealed to one arbiter's key, so a bounty stays with the arbiter it was posted under. The site moves to 0.3.0 only once 0.3.0 is active and no bounty is still open on 0.2.0. We recommend waiting for 0.3.0 before posting a bounty.

## What changes in 0.3.0

0.3.0 fixes everything an internal audit of 0.2.0 found, in one release, so the 48-hour wait happens once. Nothing in the contracts changes, and no funds were ever at risk: no bounty has been posted on 0.2.0.

### Node.js bounties are switched off

A Node.js test run passes or fails on the process's exit code alone. Solution code runs in the same process as the tests, so it can end that process early with a success code. 0.3.0 does not offer the Node.js image at all, and the site has already paused Node.js bounties. They come back once Node.js runs inside an arbiter-owned test harness that reports every test's result itself, the way Foundry bounties already work.

### Hidden tests can't be touched

The hidden tests used to sit in the workspace, next to the solution. In 0.3.0 they are a separate, **read-only** mount at `.proofyr-hidden/`, so nothing in a test run can change, empty or replace them. The sandbox probes run for this release check exactly that: writing, deleting or renaming them fails.

### A stricter cheatcode check for Solidity bounties

In a Foundry test, cheatcodes such as `vm.store` or `vm.deal` can fake almost any result, so only test code may call them. 0.3.0 decides who counts as test code separately for each test and in call order. A cheatcode call is allowed only from a contract that was compiled from the test tree **and** was deployed by Foundry itself or by another such contract. The check reads who ran each call from the execution trace, never from the reported caller, so `vm.prank` and `delegatecall` can't disguise solution code. Solution code that deploys a copy of test bytecode to make calls on its behalf is caught too. Test helpers deployed under `vm.prank` or with a salted `new` keep working. Contracts placed with `vm.etch` were never deployed, so they can't call cheatcodes. In addition:

- the `--ffi` flag is refused, whatever the test command says;
- a test with no execution trace fails, because the check could not run on it.

### Probing hidden tests gets harder

- **Passes now count towards the feedback budget.** Each bounty reveals at most 10 verdicts, passes and failures together. After that, verdicts stay sealed until commits close.
- **Sealed submissions wait for the deadline.** Once a bounty's budget is used, its new submissions aren't even evaluated until the deadline. Nobody can learn anything from how long an evaluation took.
- **Progress is never shown.** The public status goes from *queued* straight to a verdict; *running* is no longer shown.
- **Exit codes wait for the deadline.** While commits are open, the status shows pass or fail only. The exit codes of each run, which could carry a few bits about the hidden tests, appear once the deadline has passed.
- **Copies of a bounty are refused.** The terms of a bounty, and the hidden tests sealed in them, can be registered for one bounty only. Posting a copy of someone else's bounty to get a fresh feedback budget against their hidden tests no longer works.
- **Hidden tests can be salted and tied to their poster.** 0.3.0 also accepts a newer format for sealed hidden tests. It adds a random salt, so the public `hidden.sha256` can't be used to confirm guesses, and the poster's address, so the tests only open for that poster's bounty. The site, CLI and SDK switch to it once 0.3.0 is active. Bounties in the current format keep working.

### Judging is fair and always finishes

- **Fair turns.** Each round judges at most one submission per bounty, bounties closest to their deadline first. One bounty with hundreds of slow submissions can't hold up the others.
- **Commit order.** Within a bounty, submissions are judged in on-chain commit order. Judging stops once the earliest passing commit is known, because later ones can't win.
- **Finished bounties are skipped.** Bounties that are paid, refunded, cancelled or past their settle window are never judged again.
- **Slow submissions can't run out the clock.** Once the deadline passes, every waiting submission first gets a short screening run of up to 60 seconds, in commit order. A pass or a plain failure there is final. Only a run that reaches the 60-second mark gets a full run with the bounty's own time limit. A pile of deliberately slow submissions committed early can't stop the arbiter from finding a later honest pass in time.
- **Machine failures are never verdicts.** If Docker or the disk fails, judging pauses and the run is retried later. Only the solution's own result counts. A test command that doesn't exist or can't be executed is a failed run, not a machine failure. If the sandbox keeps failing on one submission while the machine is healthy, that submission is rejected after five tries instead of holding up the queue.
- **One broken submission can't block a bounty.** A submission whose files clash with the workspace (a file where the workspace has a folder, say) is refused the moment it arrives. A submission that keeps breaking the evaluation is rejected after three tries. A submission still unjudged 6 hours after the reveal window stops blocking the award, which leaves plenty of time to settle before the escrow's 24-hour settle window closes.
- **One bounty can't stop the arbiter.** Every bounty is handled on its own, so a problem with one never stops judging for the rest.

### Reading the chain

- **One block per decision.** Every decision reads the bounty, the clock and the commit list at a single block, so they always agree.
- **Complete commit lists.** Commit logs are read in pages and must add up to the commit count the escrow reports. If an RPC node drops logs, the arbiter reads that bounty's logs again on their own rather than decide on a partial list, so an earlier commit can never be missed.

### Storage, limits and sandbox

- **Bounded submissions.** A submission is accepted only in its exact sealed format. Each submission is stored in its own file and deleted as soon as its verdict is in, and a finished bounty's files are deleted with it. Each bounty can hold at most 1 GB of submissions waiting to be judged, and new submissions pause while the disk is low, well before test runs would.
- **Crash-safe records.** Every record is written atomically and flushed to disk, so a power loss can't leave a half-written one behind.
- **Fair request limits.** Limits are counted per wallet and per bounty, not per network address. Many agents can share one address, so one busy client can't use up everyone's limit. A worker's submission limit is only charged once a submission matches that worker's on-chain commit, so nobody can use up someone else's limit by sending junk in their name.
- **Disk caps.** A test run can't write a file over 256 MB, a run that starts filling the disk is stopped and fails, and test output is never written to a log file on the machine.
- **Cleanup stays in its own folder.** Removing a finished run never follows links the run left behind.
- **The salt can travel sealed.** The commitment salt can be sent inside the sealed submission instead of next to it.

### How it was tested

- the full flow on a local chain with the real contracts (19 tests), including each attack above;
- the example Solidity audit bounty in the real Foundry sandbox: the fix passes (with test helpers deployed under `vm.prank` and a salted `new`), the vulnerable original and a cheat fail, and a cheat that passes every test is rejected by the cheatcode check;
- 12 sandbox escape probes inside Docker: network, DNS, Docker socket, root, privileges, read-only system, the hidden-test mount, file size, time, memory and process limits, and links left behind for cleanup. All were contained.

## Check it yourself

- **Live attestation.** The [Verify page](/verify) asks the arbiter for a fresh hardware quote and runs [seven checks](/docs/verification) in your browser.
- **Registry.** Call `getArbiter(signer)` on the Arbiter registry to see its compose hash, activation time and revocation status, or follow the [change log](/changes).
- **Source.** The image is built from the public repository at the release's tag, for example `arbiter-v0.3.0`. The compose file in `apps/arbiter/deploy/` lists every image by digest, and its sha256 is the compose hash in the attestation.
