// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Policy} from "../Types.sol";

/// @notice An account's spending cap, guardian and waiting change (SPEC.md section 6). Every
/// function updates the policy in place at the batch's time `now_`.
library Policies {
    uint256 internal constant HOUR = 3600;

    /// @dev Applies a waiting change whose time has come, as of the time it took effect. It also
    /// unfreezes the account.
    function settle(Policy memory p, uint64 now_) internal pure {
        if (!p.pending || now_ < p.pendingAt) return;
        setCap(p, p.pendingCap, p.pendingAt);
        p.guardian = p.pendingGuardian;
        p.frozen = false;
        clearPending(p);
    }

    /// @dev allowance = min(cap, allowance + cap * elapsed / 3600), computed so that no cap can overflow.
    function refill(Policy memory p, uint64 now_) internal pure {
        if (p.cap == 0) return;
        uint256 elapsed = now_ > p.last ? now_ - p.last : 0;
        uint256 add = (p.cap / HOUR) * elapsed + ((p.cap % HOUR) * elapsed) / HOUR;
        p.allowance = add >= p.cap - p.allowance ? p.cap : p.allowance + add;
        p.last = now_;
    }

    function setCap(Policy memory p, uint256 c, uint64 now_) internal pure {
        refill(p, now_);
        if (c == 0) {
            p.cap = 0;
            p.allowance = 0;
            p.last = 0;
        } else if (p.cap == 0) {
            p.cap = c;
            p.allowance = c;
            p.last = now_;
        } else {
            p.cap = c;
            if (p.allowance > c) p.allowance = c;
        }
    }

    /// @return ok False when the account is frozen or the amount is over its allowance.
    function spend(Policy memory p, uint256 amount, uint64 now_) internal pure returns (bool ok) {
        settle(p, now_);
        if (p.frozen) return false;
        if (p.cap != 0) {
            refill(p, now_);
            if (amount > p.allowance) return false;
            p.allowance -= amount;
        }
        return true;
    }

    /// @dev The owner's change: immediate if it only tightens, otherwise it waits `delay`.
    function change(Policy memory p, uint256 c, address g, uint64 now_, uint64 delay) internal pure {
        settle(p, now_);
        bool tightens =
            !p.frozen && (p.cap == 0 || (c != 0 && c <= p.cap)) && (p.guardian == address(0) || g == p.guardian);
        if (tightens) {
            setCap(p, c, now_);
            p.guardian = g;
            clearPending(p);
        } else {
            p.pending = true;
            p.pendingCap = c;
            p.pendingGuardian = g;
            p.pendingAt = now_ + delay;
        }
    }

    function clearPending(Policy memory p) internal pure {
        p.pending = false;
        p.pendingCap = 0;
        p.pendingGuardian = address(0);
        p.pendingAt = 0;
    }
}
