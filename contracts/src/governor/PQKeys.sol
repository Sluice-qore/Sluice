// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {PQC} from "../lib/PQC.sol";

/// @title PQKeys
/// @notice Binds each account to the ML-DSA-87 key the chain's registry holds for it, once, and
/// checks QoreChain message-signing-v1 signatures against that key.
abstract contract PQKeys {
    /// @notice "qorechain-msg-v1|<chain id>|", prepended to every signed text.
    bytes public signingPrefix;

    /// @notice keccak256 of the account's ML-DSA-87 key, snapshotted once and never changed.
    mapping(address => bytes32) public keyHash;

    event KeyBound(address indexed account, bytes32 keyHash);

    error BadChainId();
    error KeyNotBound(address account);
    error WrongKey(address account);
    error BadSignature();

    constructor(string memory chainId) {
        bytes memory id = bytes(chainId);
        if (id.length == 0 || id.length > 64) revert BadChainId();
        for (uint256 i; i < id.length; ++i) {
            bytes1 ch = id[i];
            if (
                !((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch == "."
                        || ch == "_" || ch == "-")
            ) revert BadChainId();
        }
        signingPrefix = bytes.concat("qorechain-msg-v1|", id, "|");
    }

    /// @notice Anyone may bind any account whose key is registered with proof of possession.
    function bindKey(address account) external {
        _bindIfNeeded(account);
    }

    function _bindIfNeeded(address account) internal {
        if (keyHash[account] != 0) return;
        bytes32 h = keccak256(PQC.usableKey(account));
        keyHash[account] = h;
        emit KeyBound(account, h);
    }

    function _requireSigned(address account, bytes calldata pubkey, bytes calldata signature, bytes memory text)
        internal
        view
    {
        _requireKey(account, pubkey);
        if (!PQC.verify(pubkey, signature, bytes.concat(signingPrefix, text))) revert BadSignature();
    }

    /// @dev For a contract that hands the signature check itself to another contract.
    function _requireKey(address account, bytes calldata pubkey) internal view {
        bytes32 kh = keyHash[account];
        if (kh == 0) revert KeyNotBound(account);
        if (keccak256(pubkey) != kh) revert WrongKey(account);
    }
}
