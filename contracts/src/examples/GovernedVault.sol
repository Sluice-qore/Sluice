// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Governor} from "../governor/Governor.sol";
import {Texts} from "../lib/Texts.sol";

/// @title GovernedVault
/// @notice The smallest useful Governor: a vault whose withdrawals need the owner's ML-DSA-87
/// signature and leave through the exit budget, which a watcher can freeze. The example in
/// docs/GOVERNOR.md; not deployed.
contract GovernedVault is Governor {
    mapping(address => uint256) public balanceOf;
    mapping(address => uint64) public nonceOf;

    event Deposited(address indexed account, uint256 amount);
    event WithdrawalQueued(address indexed account, address indexed to, uint256 amount, uint256 claimId);

    error BadAmount();
    error BadNonce(uint64 expected);

    constructor(
        string memory chainId,
        address[] memory watcherList,
        uint8 quorum,
        uint64 freezeFor,
        uint16 burst,
        uint16 refillPerHour,
        uint256 floor
    ) Governor(chainId, watcherList, quorum, freezeFor, burst, refillPerHour, floor) {}

    /// @notice Binds the depositor's registered ML-DSA-87 key on the first deposit.
    function deposit() external payable {
        if (msg.value == 0) revert BadAmount();
        _bindIfNeeded(msg.sender);
        balanceOf[msg.sender] += msg.value;
        _addToEscrow(msg.value);
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice Queues the owner's signed withdrawal. Anyone may relay it; it pays `to`.
    function withdraw(
        address account,
        address to,
        uint256 amount,
        uint64 nonce,
        bytes calldata pubkey,
        bytes calldata signature
    ) external returns (uint256 claimId) {
        if (nonce != nonceOf[account]) revert BadNonce(nonceOf[account]);
        if (amount == 0 || amount > balanceOf[account] || to == address(0)) revert BadAmount();
        _requireSigned(account, pubkey, signature, withdrawText(account, to, amount, nonce));
        nonceOf[account] = nonce + 1;
        balanceOf[account] -= amount;
        claimId = _queuePayout(to, amount);
        emit WithdrawalQueued(account, to, amount, claimId);
    }

    /// @notice The text the owner signs, after QoreChain's message-signing prefix.
    function withdrawText(address account, address to, uint256 amount, uint64 nonce)
        public
        view
        returns (bytes memory)
    {
        return bytes.concat(
            "vault:withdraw:v1\nvault:",
            Texts.addr(address(this)),
            "\naccount:",
            Texts.addr(account),
            "\nto:",
            Texts.addr(to),
            "\namount:",
            Texts.dec(amount),
            "\nnonce:",
            Texts.dec(nonce)
        );
    }
}
