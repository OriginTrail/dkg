// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {HubDependent} from "../abstract/HubDependent.sol";
import {INamed} from "../interfaces/INamed.sol";
import {IVersioned} from "../interfaces/IVersioned.sol";
import {ICustodian} from "../interfaces/ICustodian.sol";

contract ParametersStorage is INamed, IVersioned, HubDependent {
    event ParameterChanged(string parameterName, uint256 parameterValue);
    /// @notice Emitted when the protocol treasury recipient changes. The
    ///         address is carried in its own event (rather than the
    ///         `uint256`-valued `ParameterChanged`) so off-chain indexers get a
    ///         typed `address` field.
    event ProtocolTreasurySet(address indexed treasury);

    error ZeroShardingTableSizeLimit();
    /// @notice A setter refused `name`'s value: it is outside the bounds the
    ///         setter's NatSpec gives.
    error InvalidParameter(string name);

    string private constant _NAME = "ParametersStorage";
    // Version history (recent):
    //   10.0.4 — protocol treasury fee (`protocolTreasuryFee`,
    //            `protocolTreasury`, `MAX_PROTOCOL_TREASURY_FEE`) skimmed from
    //            the staker-bound TRAC on every paid publish / update /
    //            lifetime-extension.
    //   10.1.0 — the marketplace settings (OT-RFC-27): λ, the receipt batch
    //            bounds, the budgets per subscription, the subscription lead
    //            and the base-service cap per billing window, which
    //            `QueryInferenceStorage`, `ServiceSubscriptionsStorage` and
    //            `ServiceSpendingStorage` kept before. `minimumRequiredSignatures`
    //            defaults to 2.
    string private constant _VERSION = "10.1.0";

    uint96 public minimumStake;
    uint96 public maximumStake;

    uint256 public stakeWithdrawalDelay;
    uint256 public nodeAskUpdateDelay;
    uint256 public operatorFeeUpdateDelay;

    uint16 public opWalletsLimitOnProfileCreation;
    uint16 public shardingTableSizeLimit;

    uint256 public minimumRequiredSignatures;

    uint256 public askUpperBoundFactor;
    uint256 public askLowerBoundFactor;

    uint16 public maxOperatorFee;

    uint256 public v81ReleaseEpoch;
    uint256 public publishingConvictionEpochs;

    /// @notice Protocol treasury fee in basis points (out of 10_000) skimmed
    ///         from the staker-bound TRAC on every paid publish / update /
    ///         lifetime-extension. The fee is taken out of the amount that
    ///         would otherwise flow to the staker reward pool — it does NOT
    ///         change the price a publisher pays. Default 300 (3%).
    ///
    ///         The fee is a no-op while `protocolTreasury == address(0)`
    ///         (the full amount flows to stakers), so it stays dormant until
    ///         governance wires a treasury recipient via `setProtocolTreasury`.
    uint16 public protocolTreasuryFee;

    /// @notice Recipient of the protocol treasury fee. The zero address
    ///         disables the fee entirely regardless of `protocolTreasuryFee`.
    address public protocolTreasury;

    /// @notice Minimum TRAC deposit required to register a Context Graph
    ///         on-chain (`ContextGraphs.createContextGraph`). The deposit is
    ///         held as the CG's prepaid publishing escrow — spendable by the
    ///         CG owner on publish/update/extend into that CG — and is never
    ///         cash-refundable (residue sweeps to the staker reward pool on
    ///         deactivation). Anti-spam for the unbounded-CG-creation DoS
    ///         (OT-RFC-53). Setting it to 0 disables the deposit (dormant).
    uint96 public contextGraphRegistrationDeposit;

    /// @notice Hard upper bound on `protocolTreasuryFee` (10%). Bounds
    ///         governance so the fee can never be set to an extractive level
    ///         that would starve the staker reward pool.
    uint16 public constant MAX_PROTOCOL_TREASURY_FEE = 1_000;

    /// @notice Hard upper bound on `publishingConvictionEpochs`.
    ///
    /// `DKGPublishingConvictionNFT._settleElapsed` / `_finalSweep` loop
    /// `lockDurationEpochs` times in the worst case (dormant account
    /// settled at expiry). Each iteration costs ~30–50k gas
    /// (`windowSpent` SLOAD + one or two `epochStorage.addTokensToEpochRange`
    /// writes + a `WindowSettled` event), so an unbounded
    /// `publishingConvictionEpochs` (the previous cap was `uint16.max`)
    /// would let governance brick PCAs by setting the parameter past
    /// the block-gas budget. 60 chain epochs ≈ 5 years at a 1-month
    /// epoch length and worst-cases at ~3M gas — comfortably below
    /// the block limit while leaving room for the surrounding
    /// `publish` / `topUp` / NFT-transfer work.
    uint256 public constant MAX_PUBLISHING_CONVICTION_EPOCHS = 60;

    /// @notice OT-RFC-53: minimum PCA `committedTRAC` required for a PCA-backed
    ///         Context Graph to qualify for the registration-deposit WAIVER. The
    ///         waiver lets a PCA's locked TRAC pay the per-CG anti-spam cost
    ///         instead of separate liquid TRAC, but only up to a per-PCA quota
    ///         (`committedTRAC / contextGraphRegistrationDeposit`); this floor
    ///         keeps the perk to serious PCAs and blocks the dust-PCA bypass
    ///         (a 1-wei PCA minting unlimited deposit-free CGs). Defaults to the
    ///         first conviction discount tier (25k TRAC).
    /// @dev    Declared at the END of the state variables ON PURPOSE: appending
    ///         (not inserting) keeps every prior storage slot unchanged.
    uint96 public minPcaCommitmentForCgWaiver;

    // ------------------------------------------------------------------
    // The marketplace (OT-RFC-27), since 10.1.0. Appended after every earlier
    // field. The contracts that apply them read them at each use and keep no
    // copy, except λ, which each epoch takes once, when its first value counts.
    // ------------------------------------------------------------------

    /// @notice λ, in basis points (10,000 is λ = 1): how an epoch's
    ///         query/inference pool is split between the nodes' served value
    ///         and their stake-weighted value. `QueryInferenceStorage` copies
    ///         it into an epoch's totals when the epoch's first value counts,
    ///         and the epoch keeps that copy, so a change applies to every
    ///         epoch in which no value has counted yet. Default 5,000.
    uint16 public lambdaBps;
    /// @notice The most receipt items one batch may carry. Default 256.
    uint16 public maxItemsPerBatch;
    /// @notice The most receipt groups one batch may carry. Default 32.
    uint8 public maxGroupsPerBatch;
    /// @notice The most budgets one funded subscription may carry, its top-ups
    ///         included. Default 16.
    uint8 public maxBudgetsPerSubscription;
    /// @notice How many epochs past the current one a subscription may be
    ///         funded for: 1, the default, allows the current epoch and the
    ///         next one.
    uint8 public subscriptionLeadEpochs;
    /// @notice The most a Conviction Account that `PublishingConviction`
    ///         10.0.8 or 10.1.0 scheduled in full may spend on services from one
    ///         billing window's base. `ServiceSpendingStorage` applies it only
    ///         while the Hub's `StakingV10` reads that storage, and 0 otherwise.
    ///         Default 0: such an account pays for services from its top-up
    ///         buffer alone.
    uint96 public baseServiceCapPerWindow;

    /// @notice Upper bound on `lambdaBps`: λ = 1.
    uint16 public constant MAX_LAMBDA_BPS = 10_000;
    /// @notice Upper bound on `maxItemsPerBatch`: a batch's checks loop over
    ///         its items, so this bounds a batch's gas.
    uint16 public constant MAX_ITEMS_PER_BATCH = 1_024;
    /// @notice Upper bound on `maxBudgetsPerSubscription`: a funding and a
    ///         top-up loop over the budgets, so this bounds their gas.
    uint8 public constant MAX_BUDGETS_PER_SUBSCRIPTION = 32;

    // @dev Only transactions by HubController owner or one of the owners of the MultiSig Wallet
    modifier onlyOwnerOrMultiSigOwner() {
        _checkOwnerOrMultiSigOwner();
        _;
    }

    constructor(address hubAddress, uint256 _v81ReleaseEpoch) HubDependent(hubAddress) {
        minimumStake = 50_000 ether;
        maximumStake = 10_000_000 ether;

        stakeWithdrawalDelay = 28 days;
        nodeAskUpdateDelay = 1 days;
        operatorFeeUpdateDelay = 28 days;

        opWalletsLimitOnProfileCreation = 50;
        shardingTableSizeLimit = 500;

        minimumRequiredSignatures = 2;

        askUpperBoundFactor = 1467000000000000000;
        askLowerBoundFactor = 533000000000000000;

        maxOperatorFee = 10_000;

        // Epoch when v8.1 was released on mainnet/testnet
        // Change if you ever redeploy delegatorsInfo contract on either network
        v81ReleaseEpoch = _v81ReleaseEpoch;
        publishingConvictionEpochs = 12;

        // 3% default. Dormant until `protocolTreasury` is set (defaults to
        // the zero address), so a fresh deploy behaves exactly as before
        // until governance opts in.
        protocolTreasuryFee = 300;

        // OT-RFC-53: constructor leaves the registration deposit at 0; the
        // standard deploy sets the live value (100 TRAC) via a post-deploy
        // script that calls `setContextGraphRegistrationDeposit`. This protects
        // production automatically (no manual step, no silent-off) while keeping
        // test fixtures — which don't run that script — unaffected. Governance
        // can retune or disable it anytime.

        // OT-RFC-53 waiver floor: unlike the deposit, this ships at a sane
        // non-zero default (the first conviction discount tier, 25k TRAC) so the
        // waiver is never accidentally floor-less. It is moot until the deposit
        // is activated (the waiver path is gated on deposit > 0). Governance-tunable.
        minPcaCommitmentForCgWaiver = 25_000 ether;

        // The marketplace (10.1.0). The base-service cap stays 0.
        lambdaBps = 5_000;
        maxItemsPerBatch = 256;
        maxGroupsPerBatch = 32;
        maxBudgetsPerSubscription = 16;
        subscriptionLeadEpochs = 1;
    }

    function name() external pure virtual override returns (string memory) {
        return _NAME;
    }

    function version() external pure virtual override returns (string memory) {
        return _VERSION;
    }

    function setAskUpperBoundFactor(uint256 _askUpperBoundFactor) external onlyOwnerOrMultiSigOwner {
        askUpperBoundFactor = _askUpperBoundFactor;
    }

    function setAskLowerBoundFactor(uint256 _askLowerBoundFactor) external onlyOwnerOrMultiSigOwner {
        askLowerBoundFactor = _askLowerBoundFactor;
    }

    function setMinimumRequiredSignatures(uint256 _minimumRequiredSignatures) external onlyOwnerOrMultiSigOwner {
        minimumRequiredSignatures = _minimumRequiredSignatures;

        emit ParameterChanged("minimumRequiredSignatures", _minimumRequiredSignatures);
    }

    function setMinimumStake(uint96 newMinimumStake) external onlyOwnerOrMultiSigOwner {
        minimumStake = newMinimumStake;

        emit ParameterChanged("minimumStake", newMinimumStake);
    }

    function setMaximumStake(uint96 newMaximumStake) external onlyOwnerOrMultiSigOwner {
        maximumStake = newMaximumStake;

        emit ParameterChanged("maximumStake", newMaximumStake);
    }

    function setStakeWithdrawalDelay(uint256 newStakeWithdrawalDelay) external onlyOwnerOrMultiSigOwner {
        stakeWithdrawalDelay = newStakeWithdrawalDelay;

        emit ParameterChanged("stakeWithdrawalDelay", newStakeWithdrawalDelay);
    }

    function setNodeAskUpdateDelay(uint256 newNodeAskUpdateDelay) external onlyOwnerOrMultiSigOwner {
        nodeAskUpdateDelay = newNodeAskUpdateDelay;

        emit ParameterChanged("nodeAskUpdateDelay", newNodeAskUpdateDelay);
    }

    function setOperatorFeeUpdateDelay(uint256 newOperatorFeeUpdateDelay) external onlyOwnerOrMultiSigOwner {
        operatorFeeUpdateDelay = newOperatorFeeUpdateDelay;

        emit ParameterChanged("operatorFeeUpdateDelay", newOperatorFeeUpdateDelay);
    }

    function setOpWalletsLimitOnProfileCreation(
        uint16 opWalletsLimitOnProfileCreation_
    ) external onlyOwnerOrMultiSigOwner {
        opWalletsLimitOnProfileCreation = opWalletsLimitOnProfileCreation_;

        emit ParameterChanged("opWalletsLimitOnProfileCreation", opWalletsLimitOnProfileCreation);
    }

    function setShardingTableSizeLimit(uint16 shardingTableSizeLimit_) external onlyOwnerOrMultiSigOwner {
        // Reject 0: ShardingTable._insertNode now enforces this cap
        // (`nodesCount >= limit` reverts ShardingTableIsFull), so a 0 limit would
        // freeze ALL node admission (even the first insert), bricking staking. 0
        // is never a meaningful table size — reject it rather than let it act as
        // an implicit pause switch.
        if (shardingTableSizeLimit_ == 0) revert ZeroShardingTableSizeLimit();
        shardingTableSizeLimit = shardingTableSizeLimit_;

        emit ParameterChanged("shardingTableSizeLimit", shardingTableSizeLimit);
    }

    function setMaxOperatorFee(uint16 maxOperatorFee_) external onlyOwnerOrMultiSigOwner {
        maxOperatorFee = maxOperatorFee_;

        emit ParameterChanged("maxOperatorFee", maxOperatorFee);
    }

    function setV81ReleaseEpoch(uint256 _v81ReleaseEpoch) external onlyOwnerOrMultiSigOwner {
        v81ReleaseEpoch = _v81ReleaseEpoch;

        emit ParameterChanged("v81ReleaseEpoch", _v81ReleaseEpoch);
    }

    function setPublishingConvictionEpochs(
        uint256 _publishingConvictionEpochs
    ) external onlyOwnerOrMultiSigOwner {
        require(_publishingConvictionEpochs > 0, "publishingConvictionEpochs must be > 0");
        // See `MAX_PUBLISHING_CONVICTION_EPOCHS` for the gas-budget
        // rationale. The previous `<= type(uint16).max` bound permitted
        // values that would gas-out PCA settlement.
        require(
            _publishingConvictionEpochs <= MAX_PUBLISHING_CONVICTION_EPOCHS,
            "publishingConvictionEpochs too large"
        );
        publishingConvictionEpochs = _publishingConvictionEpochs;

        emit ParameterChanged("publishingConvictionEpochs", _publishingConvictionEpochs);
    }

    function setContextGraphRegistrationDeposit(uint96 amount) external onlyOwnerOrMultiSigOwner {
        contextGraphRegistrationDeposit = amount;

        emit ParameterChanged("contextGraphRegistrationDeposit", amount);
    }

    function setMinPcaCommitmentForCgWaiver(uint96 amount) external onlyOwnerOrMultiSigOwner {
        minPcaCommitmentForCgWaiver = amount;

        emit ParameterChanged("minPcaCommitmentForCgWaiver", amount);
    }

    function setProtocolTreasuryFee(uint16 protocolTreasuryFee_) external onlyOwnerOrMultiSigOwner {
        // See `MAX_PROTOCOL_TREASURY_FEE` for the rationale on the upper
        // bound. 0 is allowed (disables the fee while keeping the recipient
        // wired) — the floor is enforced implicitly by the unsigned type.
        require(protocolTreasuryFee_ <= MAX_PROTOCOL_TREASURY_FEE, "protocolTreasuryFee too large");
        protocolTreasuryFee = protocolTreasuryFee_;

        emit ParameterChanged("protocolTreasuryFee", protocolTreasuryFee_);
    }

    function setProtocolTreasury(address protocolTreasury_) external onlyOwnerOrMultiSigOwner {
        protocolTreasury = protocolTreasury_;

        emit ProtocolTreasurySet(protocolTreasury_);
    }

    /// @notice Set λ, from 0 to 10,000 basis points. It applies to every epoch
    ///         in which no value has counted yet, the current one included.
    function setLambdaBps(uint16 lambdaBps_) external onlyOwnerOrMultiSigOwner {
        if (lambdaBps_ > MAX_LAMBDA_BPS) revert InvalidParameter("lambdaBps");
        lambdaBps = lambdaBps_;

        emit ParameterChanged("lambdaBps", lambdaBps_);
    }

    /// @notice Set the most items per receipt batch, from 1 to 1,024.
    function setMaxItemsPerBatch(uint16 maxItemsPerBatch_) external onlyOwnerOrMultiSigOwner {
        if (maxItemsPerBatch_ == 0 || maxItemsPerBatch_ > MAX_ITEMS_PER_BATCH) {
            revert InvalidParameter("maxItemsPerBatch");
        }
        maxItemsPerBatch = maxItemsPerBatch_;

        emit ParameterChanged("maxItemsPerBatch", maxItemsPerBatch_);
    }

    /// @notice Set the most groups per receipt batch, from 1 to 255.
    function setMaxGroupsPerBatch(uint8 maxGroupsPerBatch_) external onlyOwnerOrMultiSigOwner {
        if (maxGroupsPerBatch_ == 0) revert InvalidParameter("maxGroupsPerBatch");
        maxGroupsPerBatch = maxGroupsPerBatch_;

        emit ParameterChanged("maxGroupsPerBatch", maxGroupsPerBatch_);
    }

    /// @notice Set the most budgets per subscription, from 1 to 32. A lower
    ///         value leaves the subscriptions already funded as they are, but
    ///         refuses a top-up of one whose budgets, with those it adds, are
    ///         more.
    function setMaxBudgetsPerSubscription(uint8 maxBudgetsPerSubscription_) external onlyOwnerOrMultiSigOwner {
        if (maxBudgetsPerSubscription_ == 0 || maxBudgetsPerSubscription_ > MAX_BUDGETS_PER_SUBSCRIPTION) {
            revert InvalidParameter("maxBudgetsPerSubscription");
        }
        maxBudgetsPerSubscription = maxBudgetsPerSubscription_;

        emit ParameterChanged("maxBudgetsPerSubscription", maxBudgetsPerSubscription_);
    }

    /// @notice Set how many epochs past the current one a subscription may be
    ///         funded for, from 1 to 255. 1 allows the current epoch and the
    ///         next one.
    function setSubscriptionLeadEpochs(uint8 subscriptionLeadEpochs_) external onlyOwnerOrMultiSigOwner {
        if (subscriptionLeadEpochs_ == 0) revert InvalidParameter("subscriptionLeadEpochs");
        subscriptionLeadEpochs = subscriptionLeadEpochs_;

        emit ParameterChanged("subscriptionLeadEpochs", subscriptionLeadEpochs_);
    }

    /// @notice Set the base-service cap per billing window. 0 switches
    ///         spending from the base off for every account scheduled in full;
    ///         what was recorded stays. `ServiceSpendingStorage` applies a cap
    ///         above 0 only while the Hub's `StakingV10` reads that storage.
    function setBaseServiceCapPerWindow(uint96 baseServiceCapPerWindow_) external onlyOwnerOrMultiSigOwner {
        baseServiceCapPerWindow = baseServiceCapPerWindow_;

        emit ParameterChanged("baseServiceCapPerWindow", baseServiceCapPerWindow_);
    }

    function _isMultiSigOwner(address multiSigAddress) internal view returns (bool) {
        // First check if the address has contract code
        uint256 size;
        assembly {
            size := extcodesize(multiSigAddress)
        }

        // If no contract code, it's an EOA, not a multisig
        if (size == 0) {
            return false;
        }

        try ICustodian(multiSigAddress).getOwners() returns (address[] memory multiSigOwners) {
            for (uint256 i = 0; i < multiSigOwners.length; i++) {
                if (msg.sender == multiSigOwners[i]) {
                    return true;
                }
            }
        } catch {
            // Not a multisig or call reverted; treat as not owner.
        }

        return false;
    }

    function _checkOwnerOrMultiSigOwner() internal view virtual {
        address hubOwner = hub.owner();
        if (msg.sender != hubOwner && msg.sender != address(hub) && !_isMultiSigOwner(hubOwner)) {
            revert("Only Hub Owner, Hub, or Multisig Owner can call");
        }
    }
}
