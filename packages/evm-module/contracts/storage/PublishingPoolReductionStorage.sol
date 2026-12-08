// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {INamed} from "../interfaces/INamed.sol";
import {IVersioned} from "../interfaces/IVersioned.sol";
import {HubDependent} from "../abstract/HubDependent.sol";
import {HubLib} from "../libraries/HubLib.sol";
import {Chronos} from "./Chronos.sol";

/**
 * @title PublishingPoolReductionStorage
 * @notice What the Conviction Accounts that `PublishingConviction` 10.0.8 or
 *         10.1.0 scheduled in full spend on services from their base
 *         allowance, and what that takes out of the publishing pool (the
 *         staker pool, `EpochStorage` shard 1), epoch by epoch.
 *
 * Why it exists: those builds booked each billing window's whole base
 * allowance into the publishing pool up front, spread over the
 * `lockDurationEpochs` epoch-lengths that follow the window's close. From
 * `PublishingConviction` 10.4.0 such an account may pay for services from the
 * current window's base, up to a cap per window. `ServiceSubscriptions` books
 * that money in the query/inference pool, so it has to leave the publishing
 * pool along the curve the window was booked on, or it would be paid twice.
 * `EpochStorage` only adds, so the subtraction is kept here, and `StakingV10`
 * and `StakingKPI` (10.2.0 both) take it off each epoch's pool when they read
 * it: a pool smaller than its reduction reads as 0.
 *
 * What it holds:
 *   - `epochReduction(e)`: what the spends took out of epoch `e`'s publishing
 *     pool. It only grows, and only for an epoch that has not ended
 *     (`EpochEnded`), so it is final once `e` ends, as the pool is, and
 *     nothing a claim has read changes.
 *   - `windowBaseServiceSpent(accountId, w)`: what the account's services
 *     spent from billing window `w`'s base. The cap counts against it.
 *   - `baseServiceCapPerWindow`: the most such an account's services may spend
 *     from one window's base. 0 at deploy, and then such an account pays for
 *     services from its top-up buffer alone.
 *
 * Writers:
 *   - A spend is recorded only by the contract the Hub names
 *     `PublishingConviction`, resolved at the call. It passes the curve of the
 *     spend, one amount per epoch from the first, and this storage checks that
 *     the amounts sum to the spend, that the first epoch has not ended and that
 *     the spend fits the cap.
 *   - The cap is set only by the Hub owner (`onlyHubOwner`), not through
 *     `Hub.forwardCall`.
 *
 * Interlock: the cap takes effect only while the Hub's `StakingV10` reads this
 * storage, that is while its `publishingPoolReductionStorage()` names it. With
 * any other `StakingV10` the effective cap is 0, so no spend is recorded that
 * no claim subtracts, and a cap above 0 cannot be set (`PoolNotWired`).
 *
 * Never replaced, never dropped. A replacement would start empty, and every
 * epoch the recorded spends reduced would pay them twice, from the publishing
 * pool and from the query/inference pool. For the same reason, once the Hub
 * names this storage no `StakingV10` or `StakingKPI` older than 10.2.0 may be
 * registered: they do not read it. The deploy's first step (000) refuses both.
 *
 * The declaration order of the state below is the layout: slot 0 packs the
 * inherited `hub` with the cap; slots 1 and 2 hold the mappings.
 */
contract PublishingPoolReductionStorage is INamed, IVersioned, HubDependent {
    string private constant _NAME = "PublishingPoolReductionStorage";
    string private constant _VERSION = "1.0.0";

    // ============================================================
    //                          Events
    // ============================================================

    event BaseServiceCapPerWindowSet(uint96 oldValue, uint96 newValue);
    /// @notice `amount` of `accountId`'s billing window `window` paid for
    ///         services, and left the publishing pool as `epochReductions`, one
    ///         amount per epoch from `firstEpoch` on.
    event BaseServiceSpendRecorded(
        uint256 indexed accountId,
        uint256 indexed window,
        uint96 amount,
        uint256 firstEpoch,
        uint96[] epochReductions
    );

    // ============================================================
    //                          Errors
    // ============================================================

    /// @notice `epoch` has ended: its pool is final.
    error EpochEnded(uint256 epoch, uint256 currentEpoch);
    /// @notice The spend would take the window past the cap.
    error BaseServiceCapExceeded(uint256 accountId, uint256 window, uint96 spent, uint96 amount, uint96 cap);
    /// @notice The per-epoch amounts do not sum to the spend.
    error ReductionsNotConserved(uint96 amount, uint256 sum);
    error ZeroBaseServiceSpend();
    /// @notice A cap above 0 needs a `reader`, the Hub's `StakingV10`, that
    ///         reads this storage.
    error PoolNotWired(string reader);

    // ============================================================
    //          State (the declaration order is the layout)
    // ============================================================

    // Slot 0, after the inherited `hub`.
    /// @notice The most a scheduled account's services may spend from one
    ///         billing window's base, as set. `effectiveBaseServiceCap` is the
    ///         one that applies.
    uint96 public baseServiceCapPerWindow;

    // Slots 1 and 2.
    /// @notice epoch => what the recorded spends took out of its publishing
    ///         pool.
    mapping(uint256 => uint96) public epochReduction;
    /// @notice accountId => billing window => what its services spent from the
    ///         window's base.
    mapping(uint256 => mapping(uint256 => uint96)) public windowBaseServiceSpent;

    constructor(address hubAddress) HubDependent(hubAddress) {}

    function name() external pure virtual override returns (string memory) {
        return _NAME;
    }

    function version() external pure virtual override returns (string memory) {
        return _VERSION;
    }

    // ============================================================
    //                 Parameter (onlyHubOwner)
    // ============================================================

    /// @notice Set the cap per billing window. 0 switches spending from the
    ///         base off for every scheduled account; what was recorded stays.
    ///         A cap above 0 is refused until the Hub's `StakingV10` reads this
    ///         storage (`PoolNotWired`).
    function setBaseServiceCapPerWindow(uint96 value) external onlyHubOwner {
        if (value != 0 && !_stakingReadsThis()) revert PoolNotWired("StakingV10");
        uint96 old = baseServiceCapPerWindow;
        baseServiceCapPerWindow = value;
        emit BaseServiceCapPerWindowSet(old, value);
    }

    // ============================================================
    //                 Mutator (PublishingConviction)
    // ============================================================

    /**
     * @notice Record that `accountId`'s services spent `amount` from billing
     *         window `window`'s base, and take `epochReductions[i]` out of the
     *         publishing pool of epoch `firstEpoch + i`.
     * @dev    Only the contract the Hub names `PublishingConviction`. Refused
     *         for a zero `amount`, a `firstEpoch` that has ended (`EpochEnded`),
     *         amounts that do not sum to `amount` (`ReductionsNotConserved`), and
     *         a spend past the effective cap (`BaseServiceCapExceeded`).
     */
    function recordBaseServiceSpend(
        uint256 accountId,
        uint256 window,
        uint96 amount,
        uint256 firstEpoch,
        uint96[] calldata epochReductions
    ) external {
        if (msg.sender != hub.getContractAddress("PublishingConviction")) {
            revert HubLib.UnauthorizedAccess("Only PublishingConviction");
        }
        if (amount == 0) revert ZeroBaseServiceSpend();
        uint256 current = Chronos(hub.getContractAddress("Chronos")).getCurrentEpoch();
        if (firstEpoch < current) revert EpochEnded(firstEpoch, current);

        uint96 spent = windowBaseServiceSpent[accountId][window];
        uint96 cap = effectiveBaseServiceCap();
        if (uint256(spent) + uint256(amount) > uint256(cap)) {
            revert BaseServiceCapExceeded(accountId, window, spent, amount, cap);
        }

        uint256 sum;
        for (uint256 i; i < epochReductions.length; i++) {
            uint96 reduction = epochReductions[i];
            if (reduction == 0) continue;
            sum += reduction;
            epochReduction[firstEpoch + i] += reduction;
        }
        if (sum != amount) revert ReductionsNotConserved(amount, sum);

        windowBaseServiceSpent[accountId][window] = spent + amount;
        emit BaseServiceSpendRecorded(accountId, window, amount, firstEpoch, epochReductions);
    }

    // ============================================================
    //                          Views
    // ============================================================

    /// @notice The cap that applies: `baseServiceCapPerWindow` while the Hub's
    ///         `StakingV10` reads this storage, and 0 otherwise.
    function effectiveBaseServiceCap() public view returns (uint96) {
        uint96 cap = baseServiceCapPerWindow;
        if (cap == 0 || !_stakingReadsThis()) return 0;
        return cap;
    }

    /// @notice What `accountId`'s services may still spend from billing window
    ///         `window`'s base under the cap. The window's base allowance
    ///         itself is `PublishingConviction`'s to apply.
    function baseServiceRoom(uint256 accountId, uint256 window) external view returns (uint96) {
        uint96 cap = effectiveBaseServiceCap();
        uint96 spent = windowBaseServiceSpent[accountId][window];
        return spent < cap ? cap - spent : 0;
    }

    // ============================================================
    //                         Internal
    // ============================================================

    /// @dev Whether the Hub's `StakingV10` reads this storage: its
    ///      `publishingPoolReductionStorage()`, which 10.2.0 added, names it. A
    ///      Hub without `StakingV10`, a `StakingV10` without the view, and one
    ///      that reverts or names anything else, do not.
    function _stakingReadsThis() internal view returns (bool) {
        if (!hub.isContract("StakingV10")) return false;
        // solhint-disable-next-line avoid-low-level-calls
        (bool ok, bytes memory answer) = hub.getContractAddress("StakingV10").staticcall(
            abi.encodeWithSignature("publishingPoolReductionStorage()")
        );
        return ok && answer.length >= 32 && abi.decode(answer, (uint256)) == uint256(uint160(address(this)));
    }
}
