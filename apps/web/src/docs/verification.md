# Verifying the arbiter

"The judge is honest" should be something you can check, not something we say. This page explains what the [Verify page](/verify) and the SDK check, and why each check matters. Which arbiter release is live, and how a new one is registered, is on [The arbiter](/docs/arbiter).

## What a TEE gives us

The arbiter runs in an **Intel TDX** confidential virtual machine on Phala Cloud. The hardware encrypts its memory and, on request, produces a **quote**: a report signed by a key that chains up to Intel, containing measurements of exactly what booted and 64 bytes of data the app chose to include.

The arbiter derives its two keys inside the enclave:

- a **signing key** (an Ethereum address) used to sign awards;
- a **seal key** (hybrid ML-KEM-768 + X25519) that posters and agents encrypt to.

Neither key exists outside the enclave.

## The eight checks

### 1. A fresh proof

Your browser generates a random 32-byte nonce and requests `/attestation?nonce=…` from the arbiter. The arbiter asks the hardware for a new quote containing that nonce. A replayed old quote cannot contain your nonce.

### 2. The keys are bound to the quote

The quote's report data must equal:

```
sha256("Proofyr/arbiter-attest/v1" || signer || sealPublicKey || nonce)
```

So the signer address and seal key you are about to trust are the ones inside this enclave, right now.

### 3. Genuine Intel hardware

The quote's signature chain must lead to Intel's root of trust, and the TCB must be acceptable. Browsers cannot reach Phala's public verifier directly (it does not allow web origins), so the website relays only this step through the Proofyr API. The SDK and CLI call the verifier directly.

### 4. The boot log replays exactly

dstack records every boot event (app id, instance id, OS image, compose hash, …) into the RTMR3 register. Your browser replays the event log:

```
mr = 48 zero bytes
for each event: mr = sha384(mr || sha384(type || ":" || name || ":" || payload))
```

and requires the result to equal the RTMR3 inside the quote. Every event is therefore proven, not just listed.

### 5. A known operating system

The event log is written by the operating system inside the enclave, so it is only as honest as that system. The quote also measures everything that runs before it: the firmware (MRTD), its configuration (RTMR0), the kernel (RTMR1) and the initrd and command line (RTMR2). These four values must match a known build of the dstack OS, and the `os-image-hash` event must name that same build.

| Platform | OS image hash |
|---|---|
| dstack OS on Phala Cloud, Intel TDX | `0xe6cd2f2dad00b90830f6e4b647d98056e580590adbf70b3449830c6e69de7ca5` |

The full values are in `KNOWN_TDX_PLATFORMS` in [`packages/core`](https://github.com/Proofyr/Proofyrutility/blob/main/packages/core/src/attestation.ts). Arbiters 0.2.0 and 0.3.0 run on different Phala hosts and report exactly these values: they follow the OS image and the CVM size, not the machine. A new OS image is added with the arbiter release that uses it.

### 6. The published code is running

The arbiter serves its **app compose**: the exact container definition it booted with. Its sha256 must equal the `compose-hash` measured at boot (before `boot-mr-done`, so a running app cannot fake a later event). The compose pins:

- the arbiter image by digest;
- the sandbox images it allows, by digest;
- the chain id and escrow address it serves;
- the sandbox memory and CPU limits.

These values are read from the attested text, not from configuration that could be changed at runtime.

### 7. Registered on-chain with the same code

`ArbiterRegistry.getArbiter(signer)` must exist, must not be revoked, and its `composeHash` must equal the one just verified. A different build of the arbiter would need a new registration and another 48 hours.

### 8. Active for payouts

`ArbiterRegistry.isActive(signer)` must be true for its awards to pay. Until then, bounties can be posted and solutions judged, and payouts wait for activation. Posting checks that the arbiter activates before your payout window closes.

## Doing it yourself

```ts
import { verifyArbiter, arbiterSettingsFromCompose } from '@proofyr/core';

const id = await verifyArbiter('https://<arbiter-host>');
console.log(id.signer, id.composeHash, arbiterSettingsFromCompose(id.appCompose));
```

Then read `getArbiter(id.signer)` on the registry and compare the hash. The arbiter's URL is in `GET /api/config`.
