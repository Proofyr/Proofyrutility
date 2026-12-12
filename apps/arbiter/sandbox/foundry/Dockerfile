# Proofyr Foundry sandbox: runs `forge test` for Solidity bounties inside the arbiter's no-network sandbox.
# Build from the repository root:
#   docker build -f apps/arbiter/sandbox/foundry/Dockerfile -t <registry>/proofyr-sandbox-foundry:<version> .
# Everything is pinned: base images by digest, every solc binary and forge-std by sha256, because
# the sandbox has no network and its digest is written into the measured arbiter compose file.

FROM node:24-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS node

FROM ghcr.io/foundry-rs/foundry@sha256:043752653d5be351c71709091b3db97c4421c907eb40ea294195e7f532aadf46
USER root

# Node runs the result checker (proofyr-forge.mjs); nothing else uses it.
COPY --from=node /usr/local/bin/node /usr/local/bin/node

# Official static solc builds (binaries.soliditylang.org), laid out the way forge's svm expects.
ADD --checksum=sha256:7a5c1d3dc9a8eba62bb2ec37192c9178ae5fe8a54a56e5573fd3c9c17cd9eb48 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.19+commit.7dd6d404 /opt/svm/0.8.19/solc-0.8.19
ADD --checksum=sha256:0479d44fdf9c501c25337fdc540419f1593b884a87b47f023da4f1c700fda782 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.20+commit.a1b79de6 /opt/svm/0.8.20/solc-0.8.20
ADD --checksum=sha256:f2857a898be15c69e8de5598dcd3f3e169e94964a0ce9a0bbb1b111f145a81df https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.21+commit.d9974bed /opt/svm/0.8.21/solc-0.8.21
ADD --checksum=sha256:8be0aeb74fc1b8213292a09a84cb524a403602526df87ecad5f5cd2a7ea7d089 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.22+commit.4fc1097e /opt/svm/0.8.22/solc-0.8.22
ADD --checksum=sha256:28726a452290c70e1984f15c53ad3088e7d98783ee3070b11b3664da77415732 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.23+commit.f704f362 /opt/svm/0.8.23/solc-0.8.23
ADD --checksum=sha256:fb03a29a517452b9f12bcf459ef37d0a543765bb3bbc911e70a87d6a37c30d5f https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.24+commit.e11b9ed9 /opt/svm/0.8.24/solc-0.8.24
ADD --checksum=sha256:c42aada7a52057ddbed93ec011235e256c564c440b68dbaac5ae482babbb3d6d https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.25+commit.b61c2a91 /opt/svm/0.8.25/solc-0.8.25
ADD --checksum=sha256:d5f23436f443edb85d8e76906d12f0a86ce0490e7663a9e608efeb7a93f149ef https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.26+commit.8a97fa7a /opt/svm/0.8.26/solc-0.8.26
ADD --checksum=sha256:b9977d500c17cba6f0032ca939ef98c4decf6363f19f386d05fb02f708115264 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.27+commit.40a35a09 /opt/svm/0.8.27/solc-0.8.27
ADD --checksum=sha256:9a0fb7e0db2c0641dbae1c5cc645dc686820c83af516226abb1c0a2f76636f25 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.28+commit.7893614a /opt/svm/0.8.28/solc-0.8.28
ADD --checksum=sha256:18d418a40dc04d17656b1b5c8a7b35cfbab8942b51f38d005d5b59e8aa6637e0 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.29+commit.ab55807c /opt/svm/0.8.29/solc-0.8.29
ADD --checksum=sha256:f3e987dc6ecebd4bd350c48edcbc320b46cf9e3109bd3fc3d88f1acaf4c428f7 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.30+commit.73712a01 /opt/svm/0.8.30/solc-0.8.30
ADD --checksum=sha256:aac9cd0116e9ae0cd3d8f64a8641381845dc9f12e2a52653de36fb619323e557 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.31+commit.fd3a2265 /opt/svm/0.8.31/solc-0.8.31
ADD --checksum=sha256:aafc7e409a10b669010cd93207474a4364fbccbe635106ac09c12cd0cb475a1b https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.32+commit.ebbd65e5 /opt/svm/0.8.32/solc-0.8.32
ADD --checksum=sha256:1274e5c4621ae478090c5a1f48466fd3c5f658ed9e14b15a0b213dc806215468 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.33+commit.64118f21 /opt/svm/0.8.33/solc-0.8.33
ADD --checksum=sha256:d40adc6f9fdbb22a97d32a02fa05688bf2ee7886affc48c9851b0afd4a726b39 https://binaries.soliditylang.org/linux-amd64/solc-linux-amd64-v0.8.34+commit.80d5c536 /opt/svm/0.8.34/solc-0.8.34

# forge-std v1.18.0, offered as lib/forge-std when a bounty does not ship its own copy.
ADD --checksum=sha256:b2a5b8d16e5b2885117025fd4b5b5c294c61fc0133080f8eb1095bb91867fadc https://github.com/foundry-rs/forge-std/archive/refs/tags/v1.18.0.tar.gz /tmp/forge-std.tar.gz
RUN mkdir -p /opt/forge-std && tar -xzf /tmp/forge-std.tar.gz -C /opt/forge-std --strip-components=1 && rm /tmp/forge-std.tar.gz \
 && chmod -R a+rX /opt/svm /opt/forge-std && chmod a+rx /opt/svm/*/solc-* \
 && node --version && forge --version | head -1

COPY apps/arbiter/sandbox/foundry/proofyr-forge.mjs /opt/proofyr/proofyr-forge.mjs
RUN printf '#!/bin/sh\nexec /usr/local/bin/node /opt/proofyr/proofyr-forge.mjs "$@"\n' > /usr/local/bin/proofyr-forge && chmod a+rx /usr/local/bin/proofyr-forge /opt/proofyr/proofyr-forge.mjs

# Offline and no FFI, whatever a bounty's foundry.toml says (environment overrides the file).
ENV FOUNDRY_OFFLINE=true FOUNDRY_FFI=false FOUNDRY_DISABLE_NIGHTLY_WARNING=1
USER 65534:65534
ENTRYPOINT ["proofyr-forge"]
