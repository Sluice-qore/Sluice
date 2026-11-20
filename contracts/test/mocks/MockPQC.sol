// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

// Test-only stand-ins for the precompiles at 0x…0a01 and 0x…0a02. Foundry's EVM cannot run
// ML-DSA-87, so a "signature" here is 4,627 bytes starting with
// keccak256(keccak256(pubkey) || keccak256(message)), zeros after. Real ML-DSA-87 is checked on
// the live chain (evidence/2026-11-20-pqcverify-probe.txt). Never deployed.

library FakeMLDSA {
    uint256 internal constant SIG_LEN = 4627;
    uint256 internal constant PUBKEY_LEN = 2592;

    function sign(bytes memory pubkey, bytes memory message) internal pure returns (bytes memory sig) {
        sig = new bytes(SIG_LEN);
        bytes32 tag = keccak256(abi.encodePacked(keccak256(pubkey), keccak256(message)));
        assembly {
            mstore(add(sig, 32), tag)
        }
    }

    /// A deterministic 2,592-byte stand-in public key for an actor.
    function pubkeyFor(address who) internal pure returns (bytes memory key) {
        key = new bytes(PUBKEY_LEN);
        bytes32 h = keccak256(abi.encodePacked("mock-pubkey", who));
        for (uint256 off; off < PUBKEY_LEN; off += 32) {
            h = keccak256(abi.encodePacked(h));
            uint256 n = PUBKEY_LEN - off < 32 ? PUBKEY_LEN - off : 32;
            for (uint256 i; i < n; ++i) {
                key[off + i] = h[i];
            }
        }
    }
}

/// Stand-in for pqcVerify(bytes pubkey, bytes signature, bytes message) returns (bool).
contract MockPqcVerify {
    function pqcVerify(bytes calldata pubkey, bytes calldata signature, bytes calldata message)
        external
        pure
        returns (bool)
    {
        if (signature.length != FakeMLDSA.SIG_LEN) return false;
        bytes32 tag = keccak256(abi.encodePacked(keccak256(pubkey), keccak256(message)));
        if (bytes32(signature[0:32]) != tag) return false;
        for (uint256 i = 32; i < signature.length; ++i) {
            if (signature[i] != 0) return false;
        }
        return true;
    }
}

/// Stand-in for pqcKeyStatus(address) returns (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven).
contract MockPqcKeyStatus {
    struct Entry {
        bool registered;
        uint8 algorithmId;
        bytes pubkey;
        bool possessionProven;
    }

    mapping(address => Entry) internal entries;

    function set(address account, bool registered, uint8 algorithmId, bytes calldata pubkey, bool possessionProven)
        external
    {
        entries[account] = Entry(registered, algorithmId, pubkey, possessionProven);
    }

    function pqcKeyStatus(address account) external view returns (bool, uint8, bytes memory, bool) {
        Entry storage e = entries[account];
        return (e.registered, e.algorithmId, e.pubkey, e.possessionProven);
    }
}
