// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {IdentityStorage} from "./storage/IdentityStorage.sol";
import {ProfileStorage} from "./storage/ProfileStorage.sol";
import {StakingStorage} from "./storage/StakingStorage.sol";
import {ConvictionStakingStorage} from "./storage/ConvictionStakingStorage.sol";
import {Chronos} from "./storage/Chronos.sol";
import {ContractStatus} from "./abstract/ContractStatus.sol";
import {IInitializable} from "./interfaces/IInitializable.sol";
import {INamed} from "./interfaces/INamed.sol";
import {IVersioned} from "./interfaces/IVersioned.sol";
import {ProfileLib} from "./libraries/ProfileLib.sol";
import {IdentityLib} from "./libraries/IdentityLib.sol";
import {EpochStorage} from "./storage/EpochStorage.sol";
import {RandomSamplingStorage} from "./storage/RandomSamplingStorage.sol";
import {ParametersStorage} from "./storage/ParametersStorage.sol";
import {QueryInferenceSettlement} from "./QueryInferenceSettlement.sol";
import {PublishingPoolReductionStorage} from "./storage/PublishingPoolReductionStorage.sol";

contract StakingKPI is INamed, IVersioned, ContractStatus, IInitializable {
    string private constant _NAME = "StakingKPI";
    // Version history:
    //   1.0.0 — initial KPI surface (V8 stake-base + node aggregates).
    //   2.0.0 — v4.0.0 storage consolidation: node-level reads
    //           (`getNodeStats`, `getOperatorFeeStats`) switched to CSS
    //           (`getNodeStakeV10`, `getOperatorFeeBalance`) so V10 nodes
    //           report non-zero stake and fee balance. Per-delegator
    //           reads (`getOperatorStats`, `getDelegatorStats`, the reward
    //           simulator) remain V8 stake-base keyed; they are accurate for
    //           V8 archive queries but return 0 for V10 nodes. A V10
    //           tokenId-keyed equivalent is a separate follow-up PR.
    //   10.1.0 — Mirrors StakingV10 10.1.0: a node's gross reward for an
    //           epoch adds its gross from the query/inference pool (OT-RFC-27)
    //           to the publishing pool's score share before the operator fee,
    //           read through `QueryInferenceSettlement.queryInferenceGross`.
    //           The settlement is read from the Hub at each use, where the Hub
    //           holds it.
    //   10.2.0 — Mirrors StakingV10 10.2.0: the publishing pool of an epoch is
    //           read net of `epochReduction(e)` of the Hub's
    //           `PublishingPoolReductionStorage`, what the service spends of
    //           scheduled Conviction Accounts took out of it, and as 0 when the
    //           reduction is the larger. The storage is read from the Hub at
    //           each use, where the Hub holds it. Once the Hub names it, no
    //           StakingKPI older than this one may be registered.
    string private constant _VERSION = "10.2.0";
    uint256 public constant SCALE18 = 1e18;

    IdentityStorage public identityStorage;
    ProfileStorage public profileStorage;
    /// @notice V8 archive accessor. Retained ONLY for V8-stake-base-keyed
    ///         per-delegator KPI reads (`getOperatorStats`,
    ///         `getDelegatorStats`, `_simulatePrepareForStakeChange`).
    ///         These are accurate for V8 archive queries but return 0 for
    ///         V10 nodes (mandatory migration → V8 stake base unmaintained).
    ///         A V10 tokenId-keyed per-delegator KPI is deferred to a
    ///         follow-up PR.
    StakingStorage public stakingStorage;
    /// @notice v4.0.0 — V10 canonical aggregates (node stake, operator-fee
    ///         balance, per-epoch reward flags). Source of truth for the
    ///         node-level KPI surface.
    ConvictionStakingStorage public convictionStakingStorage;
    Chronos public chronos;
    RandomSamplingStorage public randomSamplingStorage;
    EpochStorage public epochStorage;
    ParametersStorage public parametersStorage;

    /**
     * @dev Initializes the StakingKPI contract with the Hub address for access control
     * Only called once during deployment
     * @param hubAddress Address of the Hub contract for access control and contract dependencies
     */
    constructor(address hubAddress) ContractStatus(hubAddress) {}

    modifier profileExists(uint72 identityId) {
        _checkProfileExists(identityId);
        _;
    }

    /**
     * @dev Initializes the contract by connecting to all required Hub storage dependencies
     * Called once during deployment to set up contract references for staking calculations
     * Only the Hub can call this function
     */
    function initialize() external onlyHub {
        identityStorage = IdentityStorage(hub.getContractAddress("IdentityStorage"));
        profileStorage = ProfileStorage(hub.getContractAddress("ProfileStorage"));
        stakingStorage = StakingStorage(hub.getContractAddress("StakingStorage"));
        convictionStakingStorage = ConvictionStakingStorage(hub.getContractAddress("ConvictionStakingStorage"));
        chronos = Chronos(hub.getContractAddress("Chronos"));
        randomSamplingStorage = RandomSamplingStorage(hub.getContractAddress("RandomSamplingStorage"));
        epochStorage = EpochStorage(hub.getContractAddress("EpochStorageV8"));
        parametersStorage = ParametersStorage(hub.getContractAddress("ParametersStorage"));
    }

    /// @notice The query/inference pool's settlement (OT-RFC-27, 10.1.0), read
    ///         from the Hub at each use, as `StakingV10` reads it; 0 where the
    ///         Hub holds none, as on a network without the pool.
    function queryInferenceSettlement() public view returns (QueryInferenceSettlement) {
        if (!hub.isContract("QueryInferenceSettlement")) return QueryInferenceSettlement(address(0));
        return QueryInferenceSettlement(hub.getContractAddress("QueryInferenceSettlement"));
    }

    /// @notice What the service spends of scheduled Conviction Accounts take
    ///         out of each epoch's publishing pool (10.2.0), read from the Hub
    ///         at each use, as `StakingV10` reads it; 0 where the Hub holds none.
    function publishingPoolReductionStorage() public view returns (PublishingPoolReductionStorage) {
        if (!hub.isContract("PublishingPoolReductionStorage")) return PublishingPoolReductionStorage(address(0));
        return PublishingPoolReductionStorage(hub.getContractAddress("PublishingPoolReductionStorage"));
    }

    /**
     * @dev Returns the name of this contract for identification purposes
     * @return Contract name as a string
     */
    function name() external pure virtual override returns (string memory) {
        return _NAME;
    }

    /**
     * @dev Returns the version of this contract for compatibility tracking
     * @return Contract version as a string
     */
    function version() external pure virtual override returns (string memory) {
        return _VERSION;
    }

    /**
     * @dev Returns the total stake of all admin keys for a node.
     *
     * @notice DEPRECATED in V10 (v2.0.0): reads V8 stake base which is
     *         unmaintained for V10 nodes (mandatory migration). Returns 0
     *         for V10-only nodes. A V10 tokenId-keyed equivalent is deferred
     *         to a follow-up PR.
     * @param identityId Node's identity ID to get total stake for
     * @return Total stake of all admin keys for the node (V8 archive only)
     */
    function getOperatorStats(uint72 identityId) external view returns (uint96) {
        bytes32[] memory adminKeys = identityStorage.getKeysByPurpose(identityId, IdentityLib.ADMIN_KEY);

        uint96 totalStake;
        for (uint256 i; i < adminKeys.length; i++) {
            uint96 delegatorStakeBase = stakingStorage.getDelegatorStakeBase(identityId, adminKeys[i]);
            totalStake += delegatorStakeBase;
        }

        return totalStake;
    }

    /**
     * @dev Returns the total node stake (v4.0.0 — V10 canonical raw TRAC
     *      sum from `ConvictionStakingStorage.nodeStakeV10`).
     * @param identityId Node's identity ID to get total stake for
     * @return Total stake of the node (V10 canonical, uint96-clamped)
     */
    function getNodeStats(uint72 identityId) external view returns (uint96) {
        // Down-cast safe under protocol invariants: `StakingV10.stake`
        // enforces `nodeStakeV10 <= maximumStake` (uint96), and the V10
        // raw stake field cannot exceed the cap.
        uint256 stake256 = convictionStakingStorage.getNodeStakeV10(identityId);
        return stake256 > type(uint96).max ? type(uint96).max : uint96(stake256);
    }

    /**
     * @dev Returns the total node operator fee balance (v4.0.0 — read from
     *      `ConvictionStakingStorage`; V8 SS balance is no longer written
     *      by the V10 claim path).
     * @param identityId Node's identity ID to get total operator fee balance for
     * @return Total node operator fee balance
     */
    function getOperatorFeeStats(uint72 identityId) external view returns (uint96) {
        return convictionStakingStorage.getOperatorFeeBalance(identityId);
    }

    /**
     * @dev Returns the total stake of a node's delegator.
     *
     * @notice DEPRECATED in V10 (v2.0.0): V8 stake base is per-(identity,address)
     *         keyed, unmaintained for V10 nodes. Returns 0 for V10-only
     *         delegators. V10 stake is per-tokenId (NFT-keyed); a V10
     *         tokenId-keyed equivalent is deferred to a follow-up PR.
     * @param identityId Node's identity ID to get total stake for
     * @param delegator Delegator's address to get stake for
     * @return Total stake of the node's delegator (V8 archive only)
     */
    function getDelegatorStats(uint72 identityId, address delegator) external view returns (uint96) {
        bytes32 delegatorKey = keccak256(abi.encodePacked(delegator));
        return stakingStorage.getDelegatorStakeBase(identityId, delegatorKey);
    }

    /**
     * @dev Calculate the reward for a delegator in an epoch (correct only for the finalized epochs).
     *
     * @notice DEPRECATED in V10 (v2.0.0): the inner `_simulatePrepareForStakeChange`
     *         reads V8 stake base which is unmaintained for V10 nodes
     *         (mandatory migration). Returns 0 for V10 delegators because
     *         `stakeBase == 0` short-circuits the reward simulator. The
     *         V10 reward path lives on `StakingV10._claim` (compound-into-raw,
     *         per-NFT). A V10 tokenId-keyed reward KPI is deferred to a
     *         follow-up PR.
     *
     * @param identityId Node's identity ID that the delegator is delegating to
     * @param epoch Epoch number to calculate rewards for (must be finalized)
     * @param delegator Delegator's address to calculate rewards for
     * @return Reward amount for the delegator in the specified epoch (V8 archive only)
     */
    function getDelegatorReward(
        uint72 identityId,
        uint256 epoch,
        address delegator
    ) external view profileExists(identityId) returns (uint256) {
        // D13 — `DelegatorsInfo.isNodeDelegator` is V8 address-keyed and
        // unregistered in V10. Dropped here: KPI still returns 0 for a
        // non-delegator through `_simulatePrepareForStakeChange` (stakeBase
        // == 0 → early return 0), so the guard is redundant under the
        // frozen-V8 archive model. V10 per-NFT KPI lives elsewhere.

        bytes32 delegatorKey = keccak256(abi.encodePacked(delegator));

        uint256 delegatorScore18 = _simulatePrepareForStakeChange(epoch, identityId, delegatorKey);
        if (delegatorScore18 == 0) return 0;

        uint256 nodeScore18 = randomSamplingStorage.getNodeEpochScore(epoch, identityId);
        if (nodeScore18 == 0) return 0;

        // Calculate the final delegators rewards pool
        uint256 netNodeRewards = getNetNodeRewards(identityId, epoch);

        if (netNodeRewards == 0) return 0;

        return (delegatorScore18 * netNodeRewards) / nodeScore18;
    }

    /**
     * @dev Fetch the net rewards for all node's delegators in an epoch (rewards of node's delegators - operator fee)
     * Calculates the total rewards available to node's delegators after operator fees are deducted
     * Handles both cases: when operator fee has been claimed and when it hasn't
     * 10.1.0 — as `StakingV10._nodeEpochReward` computes it: the node's score share of the publishing
     * pool plus its gross from the query/inference pool (OT-RFC-27), less the operator fee. For an ended
     * epoch that is what a claim pays; for the current epoch it is the split as if the epoch ended now.
     * @param identityId Node's identity ID to get net rewards for
     * @param epoch Epoch number to calculate net rewards for
     * @return Net rewards available for distribution to the node's delegators in the epoch
     */
    function getNetNodeRewards(
        uint72 identityId,
        uint256 epoch
    ) public view profileExists(identityId) returns (uint256) {
        // D3+D13 — post-V10 these flags live on ConvictionStakingStorage.
        if (convictionStakingStorage.isOperatorFeeClaimedForEpoch(identityId, epoch)) {
            return convictionStakingStorage.netNodeEpochRewards(identityId, epoch);
        }

        uint256 nodeScore18 = randomSamplingStorage.getNodeEpochScore(epoch, identityId);
        if (nodeScore18 == 0) return 0;

        uint256 allNodesScore18 = randomSamplingStorage.getAllNodesEpochScore(epoch);
        if (allNodesScore18 == 0) return 0;

        uint256 epocRewardsPool = epochStorage.getEpochPool(1, epoch);
        PublishingPoolReductionStorage reductions = publishingPoolReductionStorage();
        if (address(reductions) != address(0)) {
            uint256 reduction = reductions.epochReduction(epoch);
            epocRewardsPool = epocRewardsPool > reduction ? epocRewardsPool - reduction : 0;
        }

        uint256 totalNodeRewards = (epocRewardsPool * nodeScore18) / allNodesScore18;
        QueryInferenceSettlement settlement = queryInferenceSettlement();
        if (address(settlement) != address(0)) {
            totalNodeRewards += settlement.queryInferenceGross(epoch, identityId);
        }
        if (totalNodeRewards == 0) return 0;

        uint256 feePercentageForEpoch = profileStorage.getOperatorFeePercentageByTimestampReverse(
            identityId,
            chronos.timestampForEpoch(epoch + 1) - 1
        );
        uint96 operatorFeeAmount = uint96(
            (totalNodeRewards * feePercentageForEpoch) / parametersStorage.maxOperatorFee()
        );

        return totalNodeRewards - operatorFeeAmount;
    }

    /**
     * @dev Internal function to simulate preparing for stake change and calculate delegator score
     * Calculates what the delegator's score would be after settling all pending score changes
     * Used for reward calculations without actually updating storage state
     * @param epoch The epoch to simulate the stake change for
     * @param identityId The node identity ID the delegator is delegating to
     * @param delegatorKey The unique key identifying the delegator
     * @return delegatorScore18 The simulated delegator score after settling, scaled by 10^18
     */
    function _simulatePrepareForStakeChange(
        uint256 epoch,
        uint72 identityId,
        bytes32 delegatorKey
    ) internal view returns (uint256 delegatorScore18) {
        // 1. Current "score-per-stake"
        uint256 nodeScorePerStake36 = randomSamplingStorage.getNodeEpochScorePerStake(epoch, identityId);

        uint256 currentDelegatorScore18 = randomSamplingStorage.getEpochNodeDelegatorScore(
            epoch,
            identityId,
            delegatorKey
        );

        // 2. Last index at which this delegator was settled
        uint256 delegatorLastSettledNodeEpochScorePerStake36 = randomSamplingStorage
            .getDelegatorLastSettledNodeEpochScorePerStake(epoch, identityId, delegatorKey);

        // Nothing new to settle
        if (nodeScorePerStake36 == delegatorLastSettledNodeEpochScorePerStake36) {
            return currentDelegatorScore18;
        }

        uint96 stakeBase = stakingStorage.getDelegatorStakeBase(identityId, delegatorKey);

        // If the delegator has no stake, just bump the index and exit
        if (stakeBase == 0) {
            return currentDelegatorScore18;
        }
        // 4. Newly earned score for this delegator in the epoch
        uint256 diff36 = nodeScorePerStake36 - delegatorLastSettledNodeEpochScorePerStake36; // scaled 1e36
        uint256 scoreEarned18 = (uint256(stakeBase) * diff36) / SCALE18;

        return currentDelegatorScore18 + scoreEarned18;
    }

    /**
     * @dev Internal function to validate that a node profile exists
     * Used by modifiers and functions to ensure operations target valid nodes
     * Reverts with ProfileDoesntExist error if profile is not found
     * @param identityId Node identity ID to check existence for
     */
    function _checkProfileExists(uint72 identityId) internal view virtual {
        if (!profileStorage.profileExists(identityId)) {
            revert ProfileLib.ProfileDoesntExist(identityId);
        }
    }
}
