// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title ArbiterRegistry
/// @notice Lists the signing keys of Proofyr arbiters. Each arbiter runs inside a TEE
///         (Phala CVM, Intel TDX); its key never leaves the enclave and is bound to
///         the measured code (compose hash) through a public attestation.
/// @dev Security rules:
///      - Adding an arbiter (loosening) only takes effect after ACTIVATION_DELAY. The
///        delay is a constant, so even the owner cannot shorten it. Anyone can check
///        the published attestation during the delay and pull their tasks if needed.
///      - Revoking an arbiter (tightening) takes effect immediately, and the guardian
///        can do it too.
///      - A signer can never be registered again after it is revoked.
contract ArbiterRegistry is Ownable2Step {
    /// @notice Time between proposing an arbiter and it being allowed to sign awards.
    uint256 public constant ACTIVATION_DELAY = 48 hours;

    struct Arbiter {
        bytes32 composeHash; // measured app identity (sha256 of app-compose)
        uint64 activatesAt; // 0 = never registered
        bool revoked;
        string attestationURI; // where anyone can fetch and verify the attestation
    }

    mapping(address signer => Arbiter) private _arbiters;
    address public guardian;

    event ArbiterProposed(address indexed signer, bytes32 indexed composeHash, uint64 activatesAt, string attestationURI);
    event ArbiterRevoked(address indexed signer, address indexed by);
    event GuardianSet(address indexed guardian);

    error ZeroAddress();
    error AlreadyRegistered();
    error NotRegistered();
    error AlreadyRevoked();
    error NotAuthorized();
    error EmptyComposeHash();

    constructor(address owner_, address guardian_) Ownable(owner_) {
        _setGuardian(guardian_);
    }

    // ------------------------------------------------------------------ admin

    /// @notice Propose a new arbiter key. It becomes active after ACTIVATION_DELAY.
    function proposeArbiter(address signer, bytes32 composeHash, string calldata attestationURI) external onlyOwner {
        if (signer == address(0)) revert ZeroAddress();
        if (composeHash == bytes32(0)) revert EmptyComposeHash();
        if (_arbiters[signer].activatesAt != 0) revert AlreadyRegistered();

        uint64 activatesAt = uint64(block.timestamp + ACTIVATION_DELAY);
        _arbiters[signer] = Arbiter(composeHash, activatesAt, false, attestationURI);
        emit ArbiterProposed(signer, composeHash, activatesAt, attestationURI);
    }

    /// @notice Revoke an arbiter immediately. Callable by the owner or the guardian.
    function revokeArbiter(address signer) external {
        if (msg.sender != owner() && msg.sender != guardian) revert NotAuthorized();
        Arbiter storage a = _arbiters[signer];
        if (a.activatesAt == 0) revert NotRegistered();
        if (a.revoked) revert AlreadyRevoked();
        a.revoked = true;
        emit ArbiterRevoked(signer, msg.sender);
    }

    function setGuardian(address guardian_) external onlyOwner {
        _setGuardian(guardian_);
    }

    // ------------------------------------------------------------------ views

    /// @notice True if `signer` may sign awards right now.
    function isActive(address signer) external view returns (bool) {
        Arbiter storage a = _arbiters[signer];
        return a.activatesAt != 0 && !a.revoked && block.timestamp >= a.activatesAt;
    }

    function getArbiter(address signer) external view returns (Arbiter memory) {
        return _arbiters[signer];
    }

    // --------------------------------------------------------------- internal

    function _setGuardian(address guardian_) private {
        if (guardian_ == address(0)) revert ZeroAddress();
        guardian = guardian_;
        emit GuardianSet(guardian_);
    }
}
