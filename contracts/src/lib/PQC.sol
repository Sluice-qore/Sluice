// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

/// @notice QoreChain's post-quantum precompiles. An inactive precompile returns success with
/// empty data, so any answer that does not decode reverts: it must never count as a verdict.
/// On diana, pqcVerify returns false for malformed input rather than reverting
/// (evidence/2026-11-20-pqcverify-probe.txt).
library PQC {
    address internal constant VERIFY = 0x0000000000000000000000000000000000000a01;
    address internal constant KEY_STATUS = 0x0000000000000000000000000000000000000a02;

    uint8 internal constant ML_DSA_87 = 1;
    uint256 internal constant PUBKEY_LEN = 2592;

    error PrecompileUnavailable(address precompile);
    error KeyNotUsable(address account);

    /// @notice The account's ML-DSA-87 key, if it is registered with a proven possession.
    function usableKey(address account) internal view returns (bytes memory key) {
        (bool ok, bytes memory ret) = KEY_STATUS.staticcall(abi.encodeWithSignature("pqcKeyStatus(address)", account));
        if (!ok || ret.length == 0) revert PrecompileUnavailable(KEY_STATUS);
        bool registered;
        uint8 algorithmId;
        bool possessionProven;
        (registered, algorithmId, key, possessionProven) = abi.decode(ret, (bool, uint8, bytes, bool));
        if (!registered || algorithmId != ML_DSA_87 || !possessionProven || key.length != PUBKEY_LEN) {
            revert KeyNotUsable(account);
        }
    }

    function verify(bytes memory pubkey, bytes memory signature, bytes memory signedBytes)
        internal
        view
        returns (bool)
    {
        (bool ok, bytes memory ret) =
            VERIFY.staticcall(abi.encodeWithSignature("pqcVerify(bytes,bytes,bytes)", pubkey, signature, signedBytes));
        if (!ok || ret.length != 32) revert PrecompileUnavailable(VERIFY);
        return abi.decode(ret, (bool));
    }
}
