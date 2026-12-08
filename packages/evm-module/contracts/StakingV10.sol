// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {ShardingTable} from "./ShardingTable.sol";
import {Ask} from "./Ask.sol";
import {StakingV10Ledger} from "./StakingV10Ledger.sol";
import {QueryInferenceSettlement} from "./QueryInferenceSettlement.sol";
import {ParametersStorage} from "./storage/ParametersStorage.sol";
import {ProfileStorage} from "./storage/ProfileStorage.sol";
import {ShardingTableStorage} from "./storage/ShardingTableStorage.sol";
import {StakingStorage} from "./storage/StakingStorage.sol";
import {ConvictionStakingStorage} from "./storage/ConvictionStakingStorage.sol";
import {IdentityStorage} from "./storage/IdentityStorage.sol";
import {RandomSamplingStorage} from "./storage/RandomSamplingStorage.sol";
import {EpochStorage} from "./storage/EpochStorage.sol";
import {Chronos} from "./storage/Chronos.sol";
import {QueryInferenceStorage} from "./storage/QueryInferenceStorage.sol";
import {PublishingPoolReductionStorage} from "./storage/PublishingPoolReductionStorage.sol";
import {ContractStatus} from "./abstract/ContractStatus.sol";
import {IInitializable} from "./interfaces/IInitializable.sol";
import {INamed} from "./interfaces/INamed.sol";
import {IVersioned} from "./interfaces/IVersioned.sol";
import {IdentityLib} from "./libraries/IdentityLib.sol";
import {Permissions} from "./libraries/Permissions.sol";
import {StakingLib} from "./libraries/StakingLib.sol";
import {TokenLib} from "./libraries/TokenLib.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title StakingV10
 * @notice V10 NFT-backed staking orchestrator. Canonical staking entry point
 *         post-migration.
 *
 * V10 architecture (post-consolidation, v3.0.0 / CSS v4.0.0):
 *   - All V10 delegator state, the TRAC vault, AND operator-fee accounting
 *     live in `ConvictionStakingStorage` (CSS). CSS extends `Guardian`, holds
 *     `tokenContract`, and exposes `transferStake` for outflows. Deposits
 *     route TRAC into the CSS address; withdrawals call `cs.transferStake`.
 *   - `StakingStorage` is dead weight in the V10 hot path. It is read ONLY
 *     by `_convertToNFT` (V8→V10 drain at cutover). Operator-fee balances,
 *     operator-fee withdrawal requests, and the TRAC vault role moved into
 *     CSS in v4.0.0.
 *   - DelegatorsInfo is unregistered (D13). The two per-node-per-epoch
 *     flags it used to hold (`isOperatorFeeClaimedForEpoch`,
 *     `netNodeEpochRewards`) were absorbed into ConvictionStakingStorage.
 *   - The V8 Staking contract is unregistered. The V8-side score
 *     settlement helper (`Staking.prepareForStakeChange`) is no longer
 *     reachable from V10 (D17); the V10-native `_prepareForStakeChangeV10`
 *     handles all V10 settlement. Operator-fee request/finalize/cancel
 *     was V8-only — v3.0.0 ports it to V10 (CSS-backed) so post-consolidation
 *     deploys can fully drain operator fees without the V8 contract.
 *
 * Rewards model (D19 — compound into raw):
 *   - `claim()` walks the unclaimed window, sums TRAC rewards, and compounds
 *     them directly into the position's `raw` via `cs.increaseRaw`. The
 *     compounded TRAC therefore earns the position's current multiplier
 *     going forward. A parallel statistic-only counter
 *     `cs.cumulativeRewardsClaimed` tracks lifetime reward compounding for
 *     UI/indexer consumption.
 *   - There is no separate `rewards` bucket, no `increaseRewards` /
 *     `decreaseRewards`.
 *   - A node's reward for an epoch is its score share of the epoch's
 *     publishing pool in `EpochStorage` plus, from the activation epoch of
 *     the query/inference pool (OT-RFC-27, 10.1.0), its gross from that pool,
 *     `QueryInferenceSettlement.queryInferenceGross`. The operator fee comes
 *     off the sum, and the delegators split the rest by score.
 *
 * Withdraw model (D14 — atomic):
 *   - `withdraw()` is a single transaction. Pre-expiry is disallowed (lock
 *     still active). Post-expiry (or tier-0 rest state) it auto-claims any
 *     outstanding rewards into `raw`, pays out the full `raw` balance from
 *     the `StakingStorage` TRAC vault to the owner, and deletes the CSS
 *     position. The NFT wrapper burns the token on the back half. There is
 *     no request/cancel/finalize dance and no address-timer delay — the
 *     lock IS the delay, and partial withdrawals are not a first-class
 *     feature (re-stake the remainder for the same economic result).
 *
 * Redelegate model (D25 — in-place):
 *   - `redelegate()` is a single transaction that mutates `pos.identityId`
 *     in place on CSS via `updateOnRedelegate`. Same tokenId, same
 *     `expiryEpoch`, same rewards cursor — only the node assignment
 *     changes. `relock` continues to use the D21/D23 burn-and-mint path
 *     because relock materially changes tier / multiplier / expiry.
 */
contract StakingV10 is INamed, IVersioned, ContractStatus, IInitializable {
    using SafeERC20 for IERC20;

    // ========================================================================
    // Metadata
    // ========================================================================

    string private constant _NAME = "StakingV10";
    // Version history:
    //   2.0.0 — initial V10 orchestrator (post-migration).
    //   2.1.0 — atomic `withdraw` + in-place `redelegate`.
    //   2.2.0 — aligned with CSS v2.2.0: `PendingWithdrawal` storage gone,
    //           `redelegate` goes through `updateOnRedelegate` (tokenId +
    //           expiryEpoch preserved), `withdraw` is a single-tx exit
    //           with auto-claim.
    //   2.3.0 — D26 code-review follow-ups:
    //           * H1 — `_claim` dormancy bomb fixed: rewardless epochs
    //             early-continue (no fee-flag SSTORE, no per-epoch SLOAD
    //             storm).
    //           * H2 — expiry-split reward math extracted into a shared
    //             `_delegatorIncrementForEpoch` helper; `_claim` and
    //             `_prepareForStakeChangeV10` share one code path.
    //           * L3 — `lockTier` widened from `uint8` to `uint40` across
    //             the public surface so admins can add tier ids above 255.
    //           * L11 — `createPosition` no longer takes `multiplier18`;
    //             CSS reads it from the tier table.
    //   3.0.0 — Storage consolidation (CSS v4.0.0):
    //           * `stake` deposits TRAC into `convictionStorage` (CSS) instead
    //             of `stakingStorage` (SS). CSS extends Guardian and is the
    //             V10 TRAC vault.
    //           * `withdraw` outflow uses `convictionStorage.transferStake`.
    //           * `_claim` operator-fee accrual writes to
    //             `convictionStorage.increaseOperatorFeeBalance`.
    //           * NEW: `requestOperatorFeeWithdrawal`,
    //             `finalizeOperatorFeeWithdrawal`, `cancelOperatorFeeWithdrawal`
    //             — V10-native operator-fee withdrawal API (was V8-only). Uses
    //             `parametersStorage.stakeWithdrawalDelay` cooldown.
    //           * `stakingStorage` is retained ONLY for `_convertToNFT`'s
    //             V8→V10 drain at cutover.
    //   3.1.0 — V8→V10 migration conviction credit (CSS v4.1.0):
    //           * `allocateFromCredit`, for migrants picking lockTier 6 or 12,
    //             shortens the V10 NFT's default `expiryTimestamp` by
    //             `convictionCreditSeconds` (universal — no eligibility
    //             registry; every 6/12 migration allocation earns it).
    //           * `convictionStorage.createPosition(...)` calls now pass the
    //             new `expiryShortenedBy` arg (CSS v4.1.0). `stake` always
    //             passes 0; `_convertToNFT` passes 0 except for eligible
    //             6m/12m migrants.
    //   10.0.3 — Audit fix: mid-epoch `redelegate`/`relock` orphaned the
    //           current epoch's settled delegator score (the old
    //           (epoch, node, key) RSS slot was never read again after the
    //           identity flip / tokenId re-key).
    //           * `redelegate` / `relock` record a `RewardCarry` pointer in
    //             CSS when the settled score is non-zero.
    //           * `_claim` integrates matured carries (epoch closed) via the
    //             extracted `_nodeEpochReward` helper, then clears them.
    //   10.0.5 — Permissionless claim WITHOUT a wrapper redeploy: adds the
    //           public `claimFor(tokenId)` settlement entry point (anyone may
    //           trigger; rewards compound to the tokenId-keyed NFT owner). The
    //           `onlyConvictionNFT` `claim` keeps its 2-arg `(staker, tokenId)`
    //           signature so the deployed 10.0.3 wrapper still works post-
    //           redeploy — superseding #1302's wrapper-side change, which could
    //           not ship to mainnet without orphaning existing position NFTs.
    //           Also carries the #1297 boost-expiry reward-boundary fix (which
    //           had landed under the unchanged 10.0.4 string).
    //   10.0.6 — Size (24,524 bytes at 10.0.5, 52 under the EIP-170 limit):
    //           * The bodies of the operator-fee withdrawal
    //             (`requestOperatorFeeWithdrawal`,
    //             `finalizeOperatorFeeWithdrawal`, `cancelOperatorFeeWithdrawal`)
    //             and of the V8 drains (`drainV8ToCredit`,
    //             `drainOperatorFeeToCredit`) run in the Hub-registered
    //             `StakingV10Ledger` 1.0.0, which `initialize()` wires. Every
    //             entry point keeps its signature and its caller gate here, and
    //             forwards.
    //           * `onlyConvictionNFT` and `onlyAdmin` each call one internal
    //             check instead of inlining it.
    //           Behaviour, the ABI, the events, the errors and the storage
    //           reads and writes are unchanged.
    //   10.1.0 — The query/inference pool (OT-RFC-27):
    //           * A node's gross reward for epoch e is the publishing pool's
    //             score share, as before, plus
    //             `QueryInferenceSettlement.queryInferenceGross(e, node)` for
    //             every e from the pool's activation epoch. The operator fee
    //             and the delegator split apply to the sum, and the reward
    //             compounds into `raw` as before; reward carries take it too.
    //           * A claim reads only epochs that have ended, whose pool and
    //             counts are final, so nothing has to run first and the pool
    //             never holds a claim or a withdrawal back.
    //           * A claim reads `QueryInferenceSettlement` from the Hub, as
    //             the NFT gate reads its caller, and the activation epoch from
    //             the storage that settlement uses, so a settlement replaced
    //             in the Hub serves the next claim without a
    //             re-initialization. Where the Hub holds no settlement, as on
    //             a network without the pool, the rewards are those of 10.0.6.
    //           * A withdrawal leaves the epoch in progress claimable: it
    //             settles the position's score in that epoch and records it,
    //             with the epoch's reward carries, in
    //             `ConvictionWithdrawalStorage`, and once the epoch has ended
    //             the permissionless `claimWithdrawnEpoch` pays its share of
    //             both pools to the staker the withdrawal paid. Before, that
    //             share counted in the node's total and stayed in the vault.
    //   10.2.0 — The publishing pool net of service spends from scheduled
    //           Conviction Accounts:
    //           * A node's share of the publishing pool for epoch e is taken
    //             from the pool less `epochReduction(e)` of the Hub's
    //             `PublishingPoolReductionStorage`, and from 0 when the
    //             reduction is the larger. `PublishingConviction` 10.4.0
    //             records there what an account that 10.0.8 or 10.1.0 booked in
    //             full up front spends on services from its base allowance,
    //             along the curve its window was booked on; that money is paid
    //             from the query/inference pool instead. A reduction is
    //             written only for an epoch that has not ended, so a claim,
    //             which reads only ended epochs, always reads it whole.
    //           * A claim reads the storage from the Hub, as it reads the
    //             settlement, once per claim; where the Hub holds none, the
    //             rewards are those of 10.1.0. The new
    //             `publishingPoolReductionStorage()` view names it, and the
    //             storage takes spends only while it does.
    //           * Once the Hub names that storage, no StakingV10 older than
    //             this one may be registered: it would pay the reduced epochs
    //             in full, so the spends would be paid twice.
    string private constant _VERSION = "10.2.0";

    /// @notice Emitted when a node crosses `minimumStake` during a
    /// stake / redelegate / claim but the sharding table is full, so its
    /// admission is deferred. Admission is best-effort housekeeping: the node
    /// stays out of the ring (earning no score, which is correct) and is
    /// re-attempted on the next stake/claim once a slot frees. The caller's
    /// stake / claim / withdraw / redelegate is never blocked by a full table. #1286
    event NodeAdmissionDeferred(uint72 indexed identityId, uint256 nodeStakeV10);

    // ========================================================================
    // Constants
    // ========================================================================

    /// @notice 1e18 fixed-point scale shared with `ConvictionStakingStorage`.
    uint256 public constant SCALE18 = 1e18;

    /// @notice EpochStorage shard ID for the reward pool.
    uint256 private constant EPOCH_POOL_INDEX = 1;

    /// @dev 10.2.0 — what a claim reads beside `EpochStorage` (`_claimPools`):
    ///      the first epoch that takes the query/inference pool
    ///      (`type(uint256).max` for none), its settlement, and the storage of
    ///      the publishing pool's reductions (0 for none).
    struct ClaimPools {
        uint256 qiFromEpoch;
        QueryInferenceSettlement settlement;
        PublishingPoolReductionStorage reductions;
    }

    // ========================================================================
    // Hub-wired dependencies
    // ========================================================================

    /// @notice V8 archive accessor — present ONLY for `_convertToNFT`'s V8→V10
    ///         drain. The V10 hot path (stake/withdraw/claim/operator-fee
    ///         accrual + withdrawal) reads and writes `convictionStorage`
    ///         exclusively (v4.0.0 consolidation).
    StakingStorage public stakingStorage;
    ConvictionStakingStorage public convictionStorage;
    Chronos public chronos;
    RandomSamplingStorage public randomSamplingStorage;
    ShardingTableStorage public shardingTableStorage;
    ShardingTable public shardingTable;
    Ask public ask;
    ParametersStorage public parametersStorage;
    ProfileStorage public profileStorage;
    /// @notice IdentityStorage for `onlyAdmin(identityId)` admin-key checks
    ///         (operator-fee withdrawal request / finalize / cancel).
    IdentityStorage public identityStorage;
    IERC20 public token;
    EpochStorage public epochStorage;
    /// @dev Runs the operator-fee withdrawal and the V8 drains (10.0.6).
    ///      Internal, so the ABI is unchanged.
    StakingV10Ledger internal ledger;

    // ========================================================================
    // Events
    // ========================================================================

    event Staked(
        uint256 indexed tokenId,
        address indexed staker,
        uint72 indexed identityId,
        uint96 amount,
        uint40 lockTier
    );
    event Relocked(uint256 indexed tokenId, uint40 newLockTier, uint64 newExpiryTimestamp);
    event Redelegated(uint256 indexed tokenId, uint72 indexed oldIdentityId, uint72 indexed newIdentityId);
    /// @notice Authoritative atomic-withdraw event. `amount` is the total
    ///         TRAC paid out to `staker` (post-auto-claim `raw`). The NFT
    ///         wrapper burns `tokenId` on the back half.
    event Withdrawn(uint256 indexed tokenId, address indexed staker, uint96 amount);
    event RewardsClaimed(uint256 indexed tokenId, uint96 amount);
    /// @notice The withdrawn position `tokenId` left its share of `epoch`,
    ///         the epoch in progress at its withdrawal, to be claimed once
    ///         that epoch has ended (10.1.0).
    event WithdrawnEpochRecorded(uint256 indexed tokenId, address indexed staker, uint256 epoch);
    /// @notice `amount` of TRAC, the withdrawn position's share of `epoch`,
    ///         was paid to `staker` (10.1.0).
    event WithdrawnEpochClaimed(uint256 indexed tokenId, address indexed staker, uint256 epoch, uint96 amount);

    // ========================================================================
    // Errors
    // ========================================================================

    error InvalidLockTier();
    error LockStillActive();
    error NotPositionOwner();
    error ZeroAmount();
    error MaxStakeExceeded();
    error SameIdentity();
    error ProfileDoesNotExist();
    error RewardOverflow();
    error PositionNotFound();
    error UnclaimedEpochs();
    error V8StakingStillLive();
    error NodeAlreadyInShardingTable(uint72 identityId);
    error NodeBelowMinimumStake(uint72 identityId);
    // The operator-fee withdrawal raises these from `StakingV10Ledger` (the
    // `TokenLib` and `StakingLib` errors of the same signatures); they are
    // declared here so they stay in this contract's ABI.
    error ZeroTokenAmount();
    error AmountExceedsOperatorFeeBalance(uint96 feeBalance, uint96 amount);
    error WithdrawalWasntInitiated();
    error WithdrawalPeriodPending(uint256 nowTimestamp, uint256 endTimestamp);
    /// @notice `tokenId` holds no withdrawn epoch to claim: none was
    ///         recorded, or it has been claimed (10.1.0).
    error NoWithdrawnEpoch(uint256 tokenId);
    /// @notice `epoch`, the epoch `tokenId` was withdrawn in, has not ended
    ///         yet (10.1.0).
    error WithdrawnEpochInProgress(uint256 tokenId, uint256 epoch);

    // ========================================================================
    // Constructor + initialize
    // ========================================================================

    // solhint-disable-next-line no-empty-blocks
    constructor(address hubAddress) ContractStatus(hubAddress) {}

    /**
     * @dev Wires Hub-registered dependencies. DelegatorsInfo and the V8
     *      `Staking` contract are NOT looked up here (D3 + D17 + D13):
     *      DelegatorsInfo is unregistered by deploy script 021, V8 Staking
     *      is unregistered by deploy script 998 as part of the migration
     *      cutover.
     */
    function initialize() external onlyHub {
        stakingStorage = StakingStorage(hub.getContractAddress("StakingStorage"));
        convictionStorage = ConvictionStakingStorage(hub.getContractAddress("ConvictionStakingStorage"));
        chronos = Chronos(hub.getContractAddress("Chronos"));
        randomSamplingStorage = RandomSamplingStorage(hub.getContractAddress("RandomSamplingStorage"));
        shardingTableStorage = ShardingTableStorage(hub.getContractAddress("ShardingTableStorage"));
        shardingTable = ShardingTable(hub.getContractAddress("ShardingTable"));
        ask = Ask(hub.getContractAddress("Ask"));
        parametersStorage = ParametersStorage(hub.getContractAddress("ParametersStorage"));
        profileStorage = ProfileStorage(hub.getContractAddress("ProfileStorage"));
        identityStorage = IdentityStorage(hub.getContractAddress("IdentityStorage"));
        token = IERC20(hub.getContractAddress("Token"));
        epochStorage = EpochStorage(hub.getContractAddress("EpochStorageV8"));
        ledger = StakingV10Ledger(hub.getContractAddress("StakingV10Ledger"));
    }

    /**
     * @notice The query/inference pool's settlement (OT-RFC-27, 10.1.0), which
     *         gives each node's gross from the pool, read from the Hub at each
     *         claim, so a replaced settlement serves the next claim. 0 where
     *         the Hub holds no settlement.
     * @dev    Replacing the settlement in the Hub with a fixed one
     *         (`Hub.setContractAddress`, then its `initialize()`) strands
     *         nothing, and comes first: the new one reads the same
     *         `QueryInferenceStorage`, so every count and all the money are
     *         kept.
     *
     *         Removing it from the Hub is the emergency switch: with no
     *         settlement, a claim pays the rewards of 10.0.6, without the
     *         pool. It strands money, so:
     *           1. Funding goes on. Wallet and Conviction Account subscriptions
     *              are still funded and topped up until `QueryInferenceStorage`
     *              is paused too; `setPaused(true)` stops both.
     *           2. While the settlement is out, any one claim fixes the split
     *              of each node-epoch it passes without the pool, and for good:
     *              the pool's share stays in the vault, and registering a
     *              settlement again does not restore it. `claimFor` is
     *              permissionless, a withdrawal claims first, and
     *              `claimWithdrawnEpoch` spends its record the same way. So
     *              stop your own upkeep calls before pulling the switch, and
     *              keep the outage short.
     *           3. Sellers stop. `submitReceiptBatch` reverts, because
     *              `QueryInferenceStorage` takes writes only from Hub
     *              contracts. Work delivered but not yet batched loses its
     *              served value if its subscription's epoch ends during the
     *              outage. The money itself is not lost: an epoch with no
     *              served value rolls it forward.
     *           4. Pull the switch only with `Hub.removeContractByName`. On
     *              the Hub's last entry, `removeContractByAddress` leaves the
     *              name's pointer dangling in
     *              `UnorderedNamedContractDynamicSet`, so this lookup, and
     *              every claim and withdrawal with it, reverts until a
     *              contract under another name is added. Switch back on with
     *              a fresh deployment of the settlement and its
     *              `initialize()`: removing the last entry by name leaves its
     *              address's pointer dangling instead, and a settlement
     *              registered again is always the last entry, so registering
     *              the same address again can revert `AddressAlreadyInSet`.
     */
    function queryInferenceSettlement() public view returns (QueryInferenceSettlement) {
        if (!hub.isContract("QueryInferenceSettlement")) return QueryInferenceSettlement(address(0));
        return QueryInferenceSettlement(hub.getContractAddress("QueryInferenceSettlement"));
    }

    /// @notice The query/inference pool's storage, for its activation epoch:
    ///         the one the settlement the Hub holds reads. 0 where
    ///         the Hub holds no settlement. `QueryInferenceStorage` activates
    ///         only once this names it, so no epoch from activation on is
    ///         split without the pool.
    function queryInferenceStorage() public view returns (QueryInferenceStorage) {
        QueryInferenceSettlement settlement = queryInferenceSettlement();
        if (address(settlement) == address(0)) return QueryInferenceStorage(address(0));
        return settlement.queryInferenceStorage();
    }

    /// @notice What the service spends of scheduled Conviction Accounts take
    ///         out of each epoch's publishing pool (10.2.0), read from the Hub
    ///         at each claim; 0 where the Hub holds none. The storage takes
    ///         spends only while this names it.
    function publishingPoolReductionStorage() public view returns (PublishingPoolReductionStorage) {
        if (!hub.isContract("PublishingPoolReductionStorage")) return PublishingPoolReductionStorage(address(0));
        return PublishingPoolReductionStorage(hub.getContractAddress("PublishingPoolReductionStorage"));
    }

    function name() external pure virtual override returns (string memory) {
        return _NAME;
    }

    function version() external pure virtual override returns (string memory) {
        return _VERSION;
    }

    // ========================================================================
    // Caller gate
    // ========================================================================

    // 10.0.6 — each gate runs one internal check rather than its body inlined
    // into every function it guards: the same check, in the same place, in
    // fewer bytes.
    modifier onlyConvictionNFT() {
        _checkConvictionNFT();
        _;
    }

    /// @notice Operator-fee admin gate. Mirrors V8 `Staking.onlyAdmin` —
    ///         the caller's address (hashed) must hold ADMIN_KEY purpose
    ///         on `identityId` per `IdentityStorage`.
    modifier onlyAdmin(uint72 identityId) {
        _checkAdmin(identityId);
        _;
    }

    function _checkConvictionNFT() internal view {
        if (msg.sender != hub.getContractAddress("DKGStakingConvictionNFT")) {
            revert StakingLib.OnlyConvictionNFT();
        }
    }

    function _checkAdmin(uint72 identityId) internal view {
        if (
            !identityStorage.keyHasPurpose(
                identityId,
                keccak256(abi.encodePacked(msg.sender)),
                IdentityLib.ADMIN_KEY
            )
        ) {
            revert Permissions.OnlyProfileAdminFunction(msg.sender);
        }
    }

    // ========================================================================
    // Internal guards
    // ========================================================================

    /**
     * @dev Reverts `UnclaimedEpochs` if the position has not been claimed up
     *      to `currentEpoch - 1`.  Called at the top of every stake-changing
     *      entry point so that reward history is settled before any
     *      structural mutation. NOT called in `stake` (no prior position) or
     *      `convertToNFT` (the V10 position is being seeded fresh; the V8-
     *      side rolling rewards no longer gate migration per D7/D8).
     */
    function _requireFullyClaimed(ConvictionStakingStorage.Position memory pos) internal view {
        uint256 currentEpoch = chronos.getCurrentEpoch();
        if (currentEpoch <= 1) return;
        if (uint256(pos.lastClaimedEpoch) < currentEpoch - 1) revert UnclaimedEpochs();
    }

    // ========================================================================
    // External entry points
    // ========================================================================

    /**
     * @notice Mint a fresh NFT-backed staking position on `identityId` with
     *         `amount` TRAC locked for `lockTier` epochs.
     *
     * @dev V10 flow (D15 — CSS-only accounting):
     *        1. Amount + tier validation.
     *        2. Destination profile existence.
     *        3. maxStake cap on the DESTINATION V10 node stake
     *           (`cs.nodeStakeV10`, NOT `ss.nodeStake`). StakingStorage's
     *           node stake is V8 legacy and stale post-migration.
     *        4. V10 settlement baseline (zero stake, bumps the
     *           node-epoch-score-per-stake cursor for this token).
     *        5. TRAC transfer into the StakingStorage vault (still the
     *           protocol-wide TRAC custody).
     *        6. CSS position creation (migrationEpoch = 0 — fresh stake).
     *        7. Sharding-table insert threshold, Ask recalc.
     */
    function stake(
        address staker,
        uint256 tokenId,
        uint72 identityId,
        uint96 amount,
        uint40 lockTier
    ) external onlyConvictionNFT {
        if (amount == 0) revert ZeroAmount();
        if (!profileStorage.profileExists(identityId)) revert ProfileDoesNotExist();

        // Tier-existence / activeness is checked by CSS.createPosition.

        uint256 maxStake = uint256(parametersStorage.maximumStake());
        uint256 totalNodeStakeAfter = convictionStorage.getNodeStakeV10(identityId) + uint256(amount);
        if (totalNodeStakeAfter > maxStake) revert MaxStakeExceeded();

        if (token.allowance(staker, address(this)) < amount) {
            revert TokenLib.TooLowAllowance(address(token), token.allowance(staker, address(this)), amount);
        }

        if (token.balanceOf(staker) < amount) {
            revert TokenLib.TooLowBalance(address(token), token.balanceOf(staker), amount);
        }

        _prepareForStakeChangeV10(chronos.getCurrentEpoch(), tokenId, identityId);

        // v4.0.0 — TRAC flows into the CSS vault. CSS extends Guardian and
        // exposes `transferStake` for the withdraw outflow side. The NFT
        // wrapper never holds funds; the V8 StakingStorage is no longer in
        // the deposit path.
        //
        // Slither flags this site twice:
        //   - `arbitrary-send-erc20`: `staker` is the `from` argument. NOT
        //     arbitrary — the `onlyConvictionNFT` modifier restricts callers
        //     to the convictionNFT contract, which only invokes `stake()`
        //     for the NFT holder whose token is being created. The allowance
        //     check at line 340 above proves the `staker` authorised this
        //     specific transfer (or the call reverts before reaching here).
        //   - `unchecked-transfer`: `safeTransferFrom` (SafeERC20) reverts
        //     on failure; the false-return path Slither warns about does
        //     not apply.
        // slither-disable-next-line arbitrary-send-erc20,unchecked-transfer
        token.safeTransferFrom(staker, address(convictionStorage), amount);

        // L11 — multiplier18 is no longer passed in; CSS reads it from the
        //       tier table (single source of truth).
        // v4.1.0 — fresh V10 stakes never receive the V8 migration credit;
        //          `expiryShortenedBy` is therefore always 0 here.
        convictionStorage.createPosition(
            tokenId,
            identityId,
            amount,
            lockTier,
            0, // fresh V10 stake: no migrationEpoch
            0 // fresh V10 stake: no expiry credit
        );

        // Sharding-table maintenance gates on the V10 canonical node stake.
        ParametersStorage ps = parametersStorage;
        ShardingTableStorage sts = shardingTableStorage;
        if (!sts.nodeExists(identityId) && totalNodeStakeAfter >= uint256(ps.minimumStake())) {
            _tryAdmitNode(identityId);
        }

        ask.recalculateActiveSet();

        emit Staked(tokenId, staker, identityId, amount, lockTier);
    }

    /**
     * @notice Post-expiry re-commit of an existing position to a new lock
     *         tier. Raw stake unchanged; multiplier + expiry shift. Under
     *         D21 this is a burn-and-mint: `oldTokenId` is burned by the
     *         NFT wrapper, `newTokenId` is a freshly-minted NFT the wrapper
     *         has already allocated, and the on-chain position state moves
     *         over via the D23 `createNewPositionFromExisting` primitive.
     *
     * @dev Continuity preserved across the burn-mint:
     *        - `raw` (principal unchanged — no TRAC moves).
     *        - `cumulativeRewardsClaimed` (lifetime reward stat).
     *        - `lastClaimedEpoch` (reward cursor — prevents double-claim).
     *        - `migrationEpoch` (D6 retroactive-claim marker).
     *      Re-initialized on the new tokenId:
     *        - `lockTier`, `multiplier18`, `expiryEpoch` (the whole point
     *          of relock).
     *      `identityId` is held constant — this is relock, not redelegate.
     */
    function relock(
        address staker,
        uint256 oldTokenId,
        uint256 newTokenId,
        uint40 newLockTier
    ) external onlyConvictionNFT {
        staker; // unused — see file-header rationale.

        ConvictionStakingStorage.Position memory pos = convictionStorage.getPosition(oldTokenId);
        if (pos.identityId == 0) revert PositionNotFound();
        _requireFullyClaimed(pos);

        // D26 — timestamp-accurate lock gate. Tier-0 (expiryTimestamp == 0)
        // is already in rest state; any non-zero expiry must have elapsed.
        if (pos.expiryTimestamp != 0 && block.timestamp < uint256(pos.expiryTimestamp)) revert LockStillActive();

        uint256 currentEpoch = chronos.getCurrentEpoch();
        uint256 settledEpochScore18 = _prepareForStakeChangeV10(currentEpoch, oldTokenId, pos.identityId);

        // v10.0.3 — baseline the NEW tokenId's settlement cursor at the
        // current score-per-stake BEFORE the position exists under it
        // (cursor-bump-only branch: `positions[newTokenId].identityId == 0`).
        // Without this the new key re-integrates the epoch's score from 0
        // at the NEW multiplier — over-crediting the delegator and
        // overdrawing the node's epoch pool. Mirrors the `stake` baseline.
        _prepareForStakeChangeV10(currentEpoch, newTokenId, pos.identityId);

        // M1 + L11 — same-identity relock. CSS reads the multiplier from the
        //            tier table; no need to pass it in. Migrates any existing
        //            reward carries from oldTokenId to newTokenId (v10.0.3).
        convictionStorage.createNewPositionFromExisting(
            oldTokenId,
            newTokenId,
            pos.identityId,
            newLockTier
        );

        // v10.0.3 — the score settled this epoch lives in RSS under the OLD
        // tokenId's delegator key, which `_claim(newTokenId)` would never
        // read. Carry the pointer across the burn-mint.
        if (settledEpochScore18 > 0) {
            convictionStorage.addRewardCarry(
                newTokenId,
                pos.identityId,
                uint32(currentEpoch),
                bytes32(oldTokenId)
            );
        }

        ConvictionStakingStorage.Position memory posAfter = convictionStorage.getPosition(newTokenId);
        emit Relocked(newTokenId, newLockTier, uint64(posAfter.expiryTimestamp));
    }

    /**
     * @notice Move a position from its current node to `newIdentityId`.
     *         Same tokenId persists; only `pos.identityId` mutates.
     *         Per-node raw / effective stake moves across at `currentEpoch`;
     *         global totals invariant.
     *
     * @dev D25 — in-place redelegate. The tokenId, `expiryEpoch`,
     *      `lockTier`, `multiplier18`, `lastClaimedEpoch`, `migrationEpoch`
     *      and `cumulativeRewardsClaimed` are ALL preserved. The lock
     *      clock does NOT reset: a redelegation is a routing decision,
     *      not a new commitment. CSS's `updateOnRedelegate` moves the
     *      per-node effective-stake contribution at `currentEpoch` and
     *      reassigns the pending expiry drop from the old node to the
     *      new node at the same `expiryEpoch`.
     *
     *      Fresh stakes still gate on the destination's `maxStake` —
     *      redelegating INTO a near-capped node can still revert. The
     *      min-stake boundary on the OLD node may trigger a sharding-
     *      table removal; the new node may cross back in. Ask recalc
     *      runs once at the end.
     */
    function redelegate(
        address staker,
        uint256 tokenId,
        uint72 newIdentityId
    ) external onlyConvictionNFT {
        staker;

        ConvictionStakingStorage.Position memory pos = convictionStorage.getPosition(tokenId);
        if (pos.identityId == 0) revert PositionNotFound();
        _requireFullyClaimed(pos);
        uint72 oldIdentityId = pos.identityId;

        if (oldIdentityId == newIdentityId) revert SameIdentity();
        if (!profileStorage.profileExists(newIdentityId)) revert ProfileDoesNotExist();

        uint96 raw = pos.raw;
        require(raw > 0, "No raw");

        // Destination maxStake cap gates on V10 canonical node stake.
        uint256 newNodeStakeAfter = convictionStorage.getNodeStakeV10(newIdentityId) + uint256(raw);
        uint256 maxStake = uint256(parametersStorage.maximumStake());
        if (newNodeStakeAfter > maxStake) revert MaxStakeExceeded();

        // Settle score-per-stake indices on BOTH nodes before CSS mutates
        // effective stake (which shifts the delegator's contribution
        // between the two nodes at `currentEpoch`).
        uint256 currentEpoch = chronos.getCurrentEpoch();
        uint256 oldNodeEpochScore18 = _prepareForStakeChangeV10(currentEpoch, tokenId, oldIdentityId);
        _prepareForStakeChangeV10(currentEpoch, tokenId, newIdentityId);

        // v10.0.3 — the score settled on the OLD node for the in-progress
        // epoch becomes unreachable once `pos.identityId` flips (later
        // claims read only the current node). Record a carry pointer so
        // the next claim integrates it against the old node's pool.
        if (oldNodeEpochScore18 > 0) {
            convictionStorage.addRewardCarry(
                tokenId,
                oldIdentityId,
                uint32(currentEpoch),
                bytes32(tokenId)
            );
        }

        // D25 — in-place node swap. tokenId + expiryEpoch + reward cursor
        // preserved; per-node diffs + per-node raw + pending expiry
        // subtraction all move from oldIdentityId to newIdentityId.
        convictionStorage.updateOnRedelegate(tokenId, newIdentityId);

        // Sharding-table maintenance on BOTH nodes gates on V10 canonical stake.
        ShardingTableStorage sts = shardingTableStorage;
        uint256 minStake = uint256(parametersStorage.minimumStake());

        uint256 oldNodeStakeAfter = convictionStorage.getNodeStakeV10(oldIdentityId);
        if (sts.nodeExists(oldIdentityId) && oldNodeStakeAfter < minStake) {
            shardingTable.removeNode(oldIdentityId);
        }
        if (!sts.nodeExists(newIdentityId) && newNodeStakeAfter >= minStake) {
            _tryAdmitNode(newIdentityId);
        }

        ask.recalculateActiveSet();

        emit Redelegated(tokenId, oldIdentityId, newIdentityId);
    }

    /**
     * @notice Atomic full withdrawal. Post-expiry (or tier-0 rest state)
     *         only. Auto-claims any outstanding rewards into `raw`, pays
     *         out the full `raw` balance from the `StakingStorage` TRAC
     *         vault to `staker`, and deletes the CSS position. The NFT
     *         wrapper burns the token on return.
     *
     * @dev D14 — atomic withdraw. No request / cancel / finalize dance,
     *      no address-timer delay: the lock IS the delay. Partial
     *      withdrawals are NOT a first-class feature — a user wanting
     *      partial liquidity should withdraw the whole position and
     *      re-stake the remainder, which gives the same economic
     *      result (tier-0 with 1x multiplier is effectively liquid
     *      stake). Q3 — rewards are auto-claimed inside this call so
     *      the user sees a single button in the UI. That auto-claim walks
     *      every unclaimed epoch in this one transaction, under Base's
     *      per-transaction cap of 2^24 gas, at the cost `claim` states
     *      (about 95k gas per scored epoch before the query/inference pool,
     *      about 114k after): a position claimed at least every 100 scored
     *      epochs withdraws within it.
     *
     *      10.1.0 — the auto-claim covers every epoch that has ended. The
     *      position's score in the epoch in progress counts in its node's
     *      total for that epoch too, so it is settled here and recorded,
     *      with that epoch's reward carries, in `ConvictionWithdrawalStorage`
     *      before the position is deleted; once the epoch has ended,
     *      `claimWithdrawnEpoch` pays its share of both pools to `staker`.
     *      Nothing is recorded when there is nothing to claim.
     *
     *      So a withdrawal pays in two parts. This call pays the stake and
     *      every epoch that has ended. The epoch in progress is paid later,
     *      by `claimWithdrawnEpoch`, which anyone may call once that epoch
     *      has ended and which pushes TRAC to `staker` in a transaction of
     *      its own. A contract that stakes, such as a vault, must expect TRAC
     *      it did not call for. Someone, a keeper or the staker, has to call
     *      it: nothing claims the record by itself. No view previews the
     *      amount.
     */
    function withdraw(
        address staker,
        uint256 tokenId
    ) external onlyConvictionNFT returns (uint96 amount) {
        ConvictionStakingStorage.Position memory pos = convictionStorage.getPosition(tokenId);
        if (pos.identityId == 0) revert PositionNotFound();

        // Lock gate: pre-expiry withdrawals are disallowed. Tier-0
        // positions (`expiryTimestamp == 0`) always pass — they are the
        // rest state with no lock. D26 — timestamp-accurate.
        bool unlocked = pos.expiryTimestamp == 0 || block.timestamp >= uint256(pos.expiryTimestamp);
        if (!unlocked) revert LockStillActive();

        // Auto-claim any outstanding rewards (compounds into `raw`). Must
        // happen BEFORE reading the final raw, because compounding grows
        // it. No-op when `currentEpoch <= 1` or nothing is unclaimed.
        _claim(tokenId);

        // 10.1.0 — the epoch in progress, claimed once it has ended.
        _recordWithdrawnEpoch(staker, tokenId, pos.identityId);

        // Re-read after auto-claim — raw may have grown via compounding.
        pos = convictionStorage.getPosition(tokenId);
        amount = pos.raw;
        require(amount > 0, "No raw");
        uint72 identityId = pos.identityId;

        // Delete the position: CSS handles effective-stake diff teardown,
        // pending-expiry delta cancel, per-node enumeration pop, per-node
        // raw aggregate decrement, global total decrement, finalization.
        convictionStorage.deletePosition(tokenId);

        // v4.0.0 — TRAC flows from the CSS vault to the NFT owner.
        convictionStorage.transferStake(staker, amount);

        // Sharding-table maintenance: node may have dropped below minStake.
        uint256 newNodeStake = convictionStorage.getNodeStakeV10(identityId);
        if (
            shardingTableStorage.nodeExists(identityId) &&
            newNodeStake < uint256(parametersStorage.minimumStake())
        ) {
            shardingTable.removeNode(identityId);
        }

        ask.recalculateActiveSet();

        emit Withdrawn(tokenId, staker, amount);
    }

    // ========================================================================
    // Operator-fee withdrawal (v4.0.0)
    //
    // Operators accrue fees inside `_claim` (the gross-vs-net split). The
    // accrued balance lives on CSS (`nodeOperatorFeeBalance`); withdrawing
    // it back to the operator's wallet is a request → cooldown → finalize
    // dance, mirroring V8 `Staking.{request,finalize,cancel}OperatorFeeWithdrawal`
    // exactly. The cooldown reuses `parametersStorage.stakeWithdrawalDelay`
    // (no separate operator-fee delay parameter).
    //
    // 10.0.6 — the admin-key gate stays here; the bodies run in
    // `StakingV10Ledger`, which pays the finalized amount to the caller.
    //
    // Restake-fee-as-stake is handled by the existing 2-step path
    // (`finalizeOperatorFeeWithdrawal` → `DKGStakingConvictionNFT.createConviction`)
    // — no dedicated `restakeOperatorFee` primitive exists in V10 because
    // V10 stake is NFT-keyed and lock-tiered; the operator picks tier on
    // re-stake.
    //
    // ── Deprecated V8 lifetime statistics ─────────────────────────────────
    // V8 `StakingStorage` tracked `operatorFeeCumulative{Earned,PaidOut}Rewards`
    // (with paired events) so off-chain dashboards could compute lifetime
    // operator-fee throughput per node. V10 deliberately drops these counters:
    // the on-chain working set is `nodeOperatorFeeBalance` + queued
    // `operatorFeeWithdrawals` only. Lifetime analytics for V10 are computed
    // off-chain by replaying the existing `OperatorFeeBalanceUpdated`,
    // `OperatorFeeWithdrawalRequestCreated`, and `OperatorFeeWithdrawalRequestDeleted`
    // events (or via the per-epoch `IsOperatorFeeClaimedForEpoch` flag), and
    // are not part of the staking-storage surface. Any consumer that needs the
    // legacy cumulative reads must be ported to event replay; CSS will not be
    // extended with the V8 fields. Documented here so the omission is
    // intentional rather than an oversight in the V8→V10 consolidation.
    // ========================================================================

    /// @notice Initiate an operator-fee withdrawal. Caller must hold ADMIN_KEY
    ///         on `identityId`. Subsequent calls before finalize/cancel
    ///         augment the existing request (combined amount = old + new).
    function requestOperatorFeeWithdrawal(uint72 identityId, uint96 withdrawalAmount) external onlyAdmin(identityId) {
        ledger.requestOperatorFeeWithdrawal(identityId, withdrawalAmount);
    }

    /// @notice Complete an operator-fee withdrawal after the cooldown has
    ///         elapsed. Pays out from the CSS TRAC vault.
    function finalizeOperatorFeeWithdrawal(uint72 identityId) external onlyAdmin(identityId) {
        ledger.finalizeOperatorFeeWithdrawal(identityId, msg.sender);
    }

    /// @notice Cancel a pending operator-fee withdrawal and return the queued
    ///         amount to the operator-fee balance. No cooldown applies.
    function cancelOperatorFeeWithdrawal(uint72 identityId) external onlyAdmin(identityId) {
        ledger.cancelOperatorFeeWithdrawal(identityId);
    }

    /**
     * @notice Walk unclaimed epochs, accumulate reward, and compound it into
     *         the position's `raw` (D19). `cumulativeRewardsClaimed` tracks
     *         lifetime compounding as a statistic.
     *
     * @dev D6 — retroactive claim for migrated positions. If
     *      `pos.migrationEpoch != 0` AND `pos.migrationEpoch > pos.lastClaimedEpoch + 1`,
     *      the claim window starts from `pos.migrationEpoch` instead of
     *      `pos.lastClaimedEpoch + 1`. For a fresh V8→V10 migration where
     *      the user never claimed pre-migration, this collapses to "start
     *      the claim at the migration epoch". For a later-life migration
     *      (shouldn't happen in the mandatory-migration model but kept
     *      behavior-defined), the `max(lastClaimedEpoch+1, migrationEpoch)`
     *      semantics prevent double-claiming.
     *
     *      D19 — reward handling:
     *        1. Sum per-epoch rewards across the window (V10 math —
     *           CSS per-epoch operator fee + net-node rewards).
     *        2. `cs.increaseRaw(tokenId, rewardTotal)` — raw grows; the
     *           compounded TRAC earns the position's current multiplier
     *           going forward; per-epoch effective-stake diff updated.
     *        3. `cs.addCumulativeRewardsClaimed(tokenId, rewardTotal)` —
     *           statistic-only lifetime counter.
     *        4. `cs.setLastClaimedEpoch(tokenId, toEpoch)` — advance cursor.
     *      No StakingStorage writes.
     *
     *      Gas: a claim walks every unclaimed epoch of the position in this
     *      one transaction, and Base caps a transaction at 2^24 gas
     *      (16,777,216). The first claim on a node in an epoch costs about
     *      95k gas per scored epoch before the query/inference pool and about
     *      114k once the pool is active, more for a node with value after a run
     *      of epochs with none, so a position is to be claimed at least every 100
     *      scored epochs. From 10.2.0 each epoch also reads its reduction from
     *      `PublishingPoolReductionStorage` where the Hub names one, about 3k
     *      gas of those figures.
     */
    // The first arg (the staker address) is intentionally UNNAMED: it is
    // retained only for ABI compatibility with the DEPLOYED DKGStakingConvictionNFT
    // wrapper (10.0.3), whose owner-gated `claim` calls
    // `stakingV10.claim(msg.sender, tokenId)`. Keeping this 2-arg signature means
    // the existing wrapper keeps working after StakingV10 is redeployed — so no
    // wrapper redeploy (which would orphan position NFTs) is needed. Settlement is
    // tokenId-keyed (the NFT owner is the beneficiary), so the address is unused.
    function claim(address, uint256 tokenId) external onlyConvictionNFT {
        _claim(tokenId);
    }

    /// @notice Permissionless settlement: ANY caller may trigger a claim for
    ///         `tokenId`. Rewards compound into the tokenId-keyed position, so
    ///         the current NFT owner benefits regardless of caller — no funds
    ///         are routed to `msg.sender`. This is the wrapper-independent
    ///         permissionless-claim entry point: keepers can settle rewards (and
    ///         the per-epoch operator fee) without touching the stateful ERC-721
    ///         wrapper. `_claim` reverts `PositionNotFound` for a nonexistent or
    ///         already-withdrawn position, so no extra guard is required.
    ///         As `claim`, it walks every unclaimed epoch in one transaction,
    ///         under Base's per-transaction cap of 2^24 gas: about 95k gas per
    ///         scored epoch before the query/inference pool and about 114k
    ///         after, so a position is to be claimed at least every 100 scored
    ///         epochs.
    function claimFor(uint256 tokenId) external {
        _claim(tokenId);
    }

    /**
     * @notice Pay a withdrawn position's share of the epoch that was in
     *         progress at its withdrawal, once that epoch has ended, to the
     *         staker the withdrawal paid. Permissionless, and once per
     *         position.
     * @dev    10.1.0 — the withdrawal settled the position's score in that
     *         epoch and recorded it with the epoch's reward carries
     *         (`ConvictionWithdrawalStorage`). This runs the split `_claim`
     *         runs for an epoch: the position's score and each carry's take
     *         their share of their node's reward for the epoch (`_nodeEpochReward`),
     *         the publishing pool's and the query/inference pool's, net of
     *         the operator fee. The score is the one the position had earned
     *         by its withdrawal: a later proof on the node in that epoch adds
     *         to the positions still staked, not to it. With no position
     *         left to compound into, the share is paid in TRAC from the
     *         vault. The record is deleted before the payment.
     *
     *         It is the second part of a withdrawal's payment: the payment
     *         goes to `staker`, whoever calls, so a contract that staked
     *         receives TRAC it did not call for. Nothing calls this by
     *         itself, so a keeper or the staker does, and no view previews
     *         the amount (`StakingKPI` has none).
     * @return amount The TRAC paid.
     */
    function claimWithdrawnEpoch(uint256 tokenId) external returns (uint96 amount) {
        // Exists, has ended, and is deleted: `StakingV10Ledger.takeWithdrawal`.
        (address staker, uint72 node, uint256 epoch, ConvictionStakingStorage.RewardCarry[] memory carries) = ledger
            .takeWithdrawal(tokenId);

        ClaimPools memory pools = _claimPools();
        bytes32 delegatorKey = bytes32(tokenId);
        uint256 reward;
        // Each carry, but one that points at the position's own slot, which
        // is read once, after them.
        for (uint256 i = 0; i < carries.length; i++) {
            reward += _carryReward(node, delegatorKey, pools, carries[i]);
        }
        uint256 score18 = randomSamplingStorage.getEpochNodeDelegatorScore(epoch, node, delegatorKey);
        if (score18 > 0) reward += _nodeEpochReward(epoch, node, score18, pools);

        if (reward > type(uint96).max) revert RewardOverflow();
        amount = uint96(reward);
        if (amount > 0) convictionStorage.transferStake(staker, amount);
        emit WithdrawnEpochClaimed(tokenId, staker, epoch, amount);
    }

    /// @dev 10.1.0 — settle `tokenId`'s score in the epoch in progress on
    ///      `identityId`, and have it recorded, with the position's reward
    ///      carries, for `claimWithdrawnEpoch` (`StakingV10Ledger`), unless
    ///      there is nothing to claim. The auto-claim before it has matured
    ///      and cleared the carries of every epoch that has ended, so those
    ///      left are of the epoch in progress; the claim reads each at its
    ///      own epoch all the same.
    function _recordWithdrawnEpoch(address staker, uint256 tokenId, uint72 identityId) internal {
        uint256 epoch = chronos.getCurrentEpoch();
        uint256 score18 = _prepareForStakeChangeV10(epoch, tokenId, identityId);
        if (ledger.recordWithdrawal(tokenId, staker, identityId, epoch, score18)) {
            emit WithdrawnEpochRecorded(tokenId, staker, epoch);
        }
    }

    /**
     * @dev Internal claim body shared between the external `claim` entry
     *      point and the atomic `withdraw` path. Advances the position's
     *      reward cursor and compounds any outstanding rewards into `raw`.
     *      No-op when the position has no unclaimed window (early epochs
     *      or `lastClaimedEpoch == currentEpoch - 1`).
     */
    /// @dev Best-effort sharding-table admission. Callers gate on eligibility
    /// (node not in table AND stake >= minimumStake) before calling. A full
    /// table (`ShardingTableIsFull`) MUST NOT revert the caller's
    /// stake/claim/withdraw/redelegate — admission is opportunistic housekeeping.
    /// On failure the node stays out of the ring (earning no score, which is the
    /// correct incentive) and is re-attempted by the next stake/claim once a slot
    /// frees. Fixes #1286 (a full table previously blocked claim — and via
    /// `withdraw`'s auto-claim, raw-stake withdrawal too).
    ///
    /// NB: a node deferred while OUT of the ring earns no reward, so a later
    /// zero-reward `_claim` returns before its inline admission and will NOT
    /// re-admit it. `admitNode` below is the permissionless recovery for that.
    function _tryAdmitNode(uint72 identityId) internal {
        try shardingTable.insertNode(identityId) {
            // admitted
        } catch (bytes memory reason) {
            // Only a full table (ShardingTableIsFull) is an expected, benign
            // deferral. Any other revert (a Hub-wiring / index-invariant / future
            // check failure) is a real error we must NOT mask while the caller's
            // staking state is already mutated — rethrow the original revert.
            bytes4 selector;
            if (reason.length >= 4) {
                // solhint-disable-next-line no-inline-assembly
                assembly {
                    selector := mload(add(reason, 0x20))
                }
            }
            if (selector == ShardingTable.ShardingTableIsFull.selector) {
                // ShardingTable rolled back its own state on the full-table revert;
                // it is a trusted Hub-registered contract, so emitting after the
                // call is safe (slither reentrancy-events false positive).
                // slither-disable-next-line reentrancy-events
                emit NodeAdmissionDeferred(identityId, convictionStorage.getNodeStakeV10(identityId));
            } else {
                // solhint-disable-next-line no-inline-assembly
                assembly {
                    revert(add(reason, 0x20), mload(reason))
                }
            }
        }
    }

    /// @notice Permissionless maintenance: admit a node that is eligible for the
    /// sharding table (V10 stake >= `minimumStake`) but not currently in it —
    /// e.g. one whose opportunistic admission was deferred because the table was
    /// full (`_tryAdmitNode` / #1286). Anyone may bring an eligible node into the
    /// ring once a slot frees, without the node's staker needing to add stake or
    /// trigger a reward claim (a zero-reward `_claim` returns before its inline
    /// admission). Reverts `ShardingTableIsFull` if the table is still full (so
    /// the caller learns), or `NodeAlreadyInShardingTable` / `NodeBelowMinimumStake`
    /// if the node is not eligible.
    function admitNode(uint72 identityId) external {
        if (shardingTableStorage.nodeExists(identityId)) {
            revert NodeAlreadyInShardingTable(identityId);
        }
        if (convictionStorage.getNodeStakeV10(identityId) < uint256(parametersStorage.minimumStake())) {
            revert NodeBelowMinimumStake(identityId);
        }
        shardingTable.insertNode(identityId);
        ask.recalculateActiveSet();
    }

    function _claim(uint256 tokenId) internal {
        ConvictionStakingStorage.Position memory pos = convictionStorage.getPosition(tokenId);
        if (pos.identityId == 0) revert PositionNotFound();

        uint256 currentEpoch = chronos.getCurrentEpoch();
        if (currentEpoch <= 1) return;

        // D6 — retroactive claim on migrationEpoch.
        uint256 lastClaimed = uint256(pos.lastClaimedEpoch);
        uint256 migrationEpoch = uint256(pos.migrationEpoch);
        uint256 claimFromEpoch = lastClaimed + 1;
        if (migrationEpoch != 0 && migrationEpoch > claimFromEpoch) {
            claimFromEpoch = migrationEpoch;
        }
        uint256 claimToEpoch = currentEpoch - 1;
        if (claimFromEpoch > claimToEpoch) return;

        _prepareForStakeChangeV10(currentEpoch, tokenId, pos.identityId);

        // 10.1.0 — the epochs from the activation epoch on take the
        // query/inference pool, through the settlement the Hub holds now;
        // 10.2.0 — each epoch's publishing pool is read net of the service
        // spends of scheduled Conviction Accounts (`_claimPools`).
        ClaimPools memory pools = _claimPools();

        // Local cache.
        uint256 rawU = uint256(pos.raw);
        uint256 mult18 = uint256(pos.multiplier18);
        uint256 expiryTs = uint256(pos.expiryTimestamp);
        // D26 — wall-clock → epoch projection of the position's expiry.
        // 0 for tier-0 (no boost, no expiry).
        uint256 expiryEpoch = expiryTs == 0 ? 0 : chronos.epochAtTimestamp(expiryTs);
        uint72 identityId = pos.identityId;
        bytes32 delegatorKey = bytes32(tokenId);

        uint256 effBoosted = (rawU * mult18) / SCALE18;
        uint256 effBase = rawU;

        uint256 rewardTotal = 0;
        for (uint256 e = claimFromEpoch; e <= claimToEpoch; e++) {
            // H1 — fast path for rewardless epochs. `getEpochLastScorePerStake`
            // is 0 iff no proof was ever submitted on this node in epoch `e`.
            // When that is the case: no node score, no delegator score, no
            // operator-fee math, nothing to settle. Skipping here collapses a
            // dormant-epoch iteration from ~25k gas (4 SLOADs + 1 SSTORE for
            // the fee flag) to ~2k gas (single SLOAD + continue). This is
            // what keeps long-dormant tier-0 positions claimable.
            uint256 scorePerStake36 = randomSamplingStorage.getEpochLastScorePerStake(identityId, e);
            if (scorePerStake36 == 0) continue;

            uint256 settledDelegatorScore18 = randomSamplingStorage.getEpochNodeDelegatorScore(
                e,
                identityId,
                delegatorKey
            );
            uint256 lastSettledIndex36 = randomSamplingStorage
                .getDelegatorLastSettledNodeEpochScorePerStake(e, identityId, delegatorKey);

            // H2 — expiry-split reward integration shared with
            //      `_prepareForStakeChangeV10`.
            uint256 unsettledDelegatorScore18 = _delegatorIncrementForEpoch(
                e,
                identityId,
                scorePerStake36,
                lastSettledIndex36,
                effBoosted,
                effBase,
                expiryTs,
                expiryEpoch
            );
            uint256 delegatorScore18 = settledDelegatorScore18 + unsettledDelegatorScore18;

            rewardTotal += _nodeEpochReward(e, identityId, delegatorScore18, pools);
        }

        // v10.0.3 — integrate matured reward carries (pointers to RSS score
        // slots recorded by mid-epoch `redelegate`/`relock`; see CSS struct
        // docs). A carry matures once its epoch is <= `claimToEpoch`.
        {
            ConvictionStakingStorage.RewardCarry[] memory carries =
                convictionStorage.getRewardCarries(tokenId);
            bool carriesMatured = false;
            for (uint256 i = 0; i < carries.length; i++) {
                ConvictionStakingStorage.RewardCarry memory carry = carries[i];
                if (uint256(carry.epoch) > claimToEpoch) continue;
                carriesMatured = true;
                // The main loop above already integrated the position's
                // CURRENT (node, key) slot for every epoch in the window, so
                // a carry that points at it (e.g. A→B→A round-trip) pays 0.
                rewardTotal += _carryReward(identityId, delegatorKey, pools, carry);
            }
            if (carriesMatured) {
                convictionStorage.clearRewardCarries(tokenId, uint32(claimToEpoch));
            }
        }

        if (rewardTotal == 0) {
            // No-reward window: just advance the claim cursor.
            convictionStorage.setLastClaimedEpoch(tokenId, uint32(claimToEpoch));
            return;
        }

        if (rewardTotal > type(uint96).max) revert RewardOverflow();
        uint96 rewardU96 = uint96(rewardTotal);

        // D19 — compound into raw. CSS writes the per-epoch effective-stake
        // diff and bumps nodeStakeV10 / totalStakeV10 in lockstep. The
        // compounded TRAC earns the position's current multiplier.
        convictionStorage.increaseRaw(tokenId, rewardU96);
        convictionStorage.addCumulativeRewardsClaimed(tokenId, rewardU96);

        // Sharding-table + Ask housekeeping — the reward compound grew
        // node stake; a node previously under `minimumStake` may now be
        // eligible for the sharding table. Reward is always an increase,
        // so only the cross-above-minimum insert is needed.
        {
            uint256 newNodeStake = convictionStorage.getNodeStakeV10(identityId);
            if (
                !shardingTableStorage.nodeExists(identityId) &&
                newNodeStake >= uint256(parametersStorage.minimumStake())
            ) {
                _tryAdmitNode(identityId);
            }
        }
        ask.recalculateActiveSet();

        convictionStorage.setLastClaimedEpoch(tokenId, uint32(claimToEpoch));

        emit RewardsClaimed(tokenId, rewardU96);
    }

    // ========================================================================
    // V8→V10 "pool & allocate" migration workers
    // ========================================================================
    //
    // The NFT wrapper (DKGStakingConvictionNFT) is the only caller
    // (onlyConvictionNFT). It owns the tokenId counter + ERC-721 mint and the
    // owner gating; these workers do the privileged StakingStorage/CSS
    // mutations. `drainV8ToCredit` is the drain half of the old `_convertToNFT`
    // (now per-node, mints nothing, credits CSS); `allocateFromCredit` is the
    // V10-seed half (now funded from migration credit, not a fresh transfer).
    // 10.0.6 — the two drains run in `StakingV10Ledger`, behind the wrapper
    // gate here.

    /// @notice Drain ALL of `delegator`'s V8 stake on `identityId` (active
    ///         stakeBase + any pending withdrawal) into their migration
    ///         credit on CSS. Returns the drained `total` so the wrapper can
    ///         aggregate across nodes and revert if the grand total is zero;
    ///         a node with no V8 stake contributes 0 (no revert here).
    ///         Reverts `V8StakingStillLive` while the V8 `Staking` logic is
    ///         still registered.
    function drainV8ToCredit(
        address delegator,
        uint72 identityId
    ) external onlyConvictionNFT returns (uint96 total) {
        return ledger.drainV8ToCredit(delegator, identityId);
    }

    /// @notice Drain node `identityId`'s V8 operator fee (the resting
    ///         `operatorFeeBalance` PLUS any open fee-withdrawal request) into
    ///         `operator`'s migration credit on CSS. Returns the drained
    ///         `total`; a node with no fee contributes 0 (no revert here), so
    ///         the wrapper can sweep in bulk. Reverts `OnlyProfileAdminFunction`
    ///         unless `operator` holds ADMIN_KEY on the node, when there is a
    ///         fee to drain, and `V8StakingStillLive` while the V8 `Staking`
    ///         logic is still registered.
    function drainOperatorFeeToCredit(
        uint72 identityId,
        address operator
    ) external onlyConvictionNFT returns (uint96 total) {
        return ledger.drainOperatorFeeToCredit(identityId, operator);
    }

    /// @notice Spend `amount` of `staker`'s migration credit into a fresh V10
    ///         conviction position on `targetNode` at `lockTier`. Runs the full
    ///         stake tail (score-cursor baseline → createPosition → sharding
    ///         insert → ask recalc). Any tier-6/12 allocation applies the
    ///         `convictionCreditSeconds` lock-shortening (universal). The
    ///         wrapper supplies `tokenId` and mints after.
    function allocateFromCredit(
        address staker,
        uint256 tokenId,
        uint72 targetNode,
        uint96 amount,
        uint40 lockTier
    ) external onlyConvictionNFT returns (bool creditApplied) {
        if (!profileStorage.profileExists(targetNode)) revert ProfileDoesNotExist();
        ConvictionStakingStorage cs = convictionStorage;
        // Active-tier check: createPosition skips _requireActiveTier on the
        // migration path (migrationEpoch > 0), and this is a NEW tier choice
        // (not honoring a prior V8 commitment), so reject deactivated tiers —
        // EXCEPT tier 0. Tier 0 is the no-lock recovery sink that guarantees
        // admin-drained credit is always withdrawable in two txs (allocate
        // tier-0 -> withdraw); exempting it keeps that safety net independent of
        // whether the owner has retired the no-lock product.
        require(lockTier == 0 || cs.getTier(lockTier).active, "Inactive tier");

        // maxStake cap on the destination node (post-allocation aggregate).
        if (cs.getNodeStakeV10(targetNode) + uint256(amount) > uint256(parametersStorage.maximumStake())) {
            revert MaxStakeExceeded();
        }

        // Debit credit (reverts if amount == 0 or > migrationCredit). The
        // tier-6/12 conviction lock-credit is universal — any 6/12
        // migration allocation earns it (no per-staker eligibility).
        cs.spendMigrationCredit(staker, amount);
        // `creditApplied` must reflect shortening that was ACTUALLY applied:
        // a tier-6/12 allocation while `convictionCreditSeconds == 0` (credit
        // not yet configured) shortens by 0, so the flag/event would otherwise
        // claim a credit that wasn't granted. Gate it on a non-zero duration.
        uint40 creditSeconds = cs.convictionCreditSeconds();
        creditApplied = (lockTier == 6 || lockTier == 12) && creditSeconds > 0;
        uint40 expiryShortenedBy = creditApplied ? creditSeconds : 0;

        uint256 currentEpoch = chronos.getCurrentEpoch();
        // Baseline the V10 score cursor BEFORE createPosition so the creation
        // epoch is not retroactively over-credited.
        _prepareForStakeChangeV10(currentEpoch, tokenId, targetNode);

        cs.createPosition(tokenId, targetNode, amount, lockTier, uint32(currentEpoch), expiryShortenedBy);

        if (
            !shardingTableStorage.nodeExists(targetNode) &&
            cs.getNodeStakeV10(targetNode) >= uint256(parametersStorage.minimumStake())
        ) {
            _tryAdmitNode(targetNode);
        }
        ask.recalculateActiveSet();
    }

    /// @notice Set the V8→V10 conviction lock-credit (seconds) on CSS. Driven
    ///         by the owner-gated `setConvictionCreditSeconds` entrypoint on the
    ///         NFT wrapper (no freeze gate; settable any time pre-sweep).
    function setConvictionCreditSeconds(uint40 secondsValue) external onlyConvictionNFT {
        convictionStorage.setConvictionCreditSeconds(secondsValue);
    }

    /**
     * @notice Admin: set the V10 launch epoch marker on CSS. This is the
     *         retroactive-attribution boundary used by the admin migration
     *         bookkeeping and off-chain analytics. Expected to be called
     *         exactly once, in the deploy-script migration cutover. Gate
     *         enforced at the NFT wrapper (`onlyOwnerOrMultiSigOwner`).
     *
     * @dev D7 — the V10 launch epoch is the cutoff past which V8-era
     *      state should not continue to accrue rewards; anything the
     *      migration process hasn't swept by this epoch is treated as a
     *      straggler and drained via `adminDrainBatch` / `adminMigrateToCredit`.
     */
    function setV10LaunchEpoch(uint256 epoch) external onlyConvictionNFT {
        convictionStorage.setV10LaunchEpoch(epoch);
    }


    // ========================================================================
    // Internal helpers — V10 score-per-stake settlement
    // ========================================================================

    /**
     * @dev Convert a delegator's epoch score on `identityId` into TRAC,
     *      lazily materializing the node's operator-fee split for `(e,
     *      identityId)` on first touch. Extracted from the `_claim` epoch
     *      loop (v10.0.3) so reward carries share the exact same math.
     *
     *      H1 note — on epochs with `scorePerStake36 > 0 && nodeScore18 ==
     *      0` this returns 0. That combination is essentially impossible in
     *      production (score-per-stake can only be advanced by submitProof,
     *      which also adds to node score), but defensive: there is no fee
     *      to collect and no reward.
     *
     *      10.1.0 — for `e >= qiFromEpoch` the node's gross from the
     *      query/inference pool, read from `settlement`, joins the publishing
     *      pool's share before the operator fee and the delegator split. A
     *      node counts receipt value in an epoch only with a positive node
     *      score in it, so a node with such a gross never takes the early
     *      return above.
     *
     *      10.2.0 — the publishing pool is read net of `pools.reductions`'
     *      entry for `e` (none where it is unset), and as 0 when that is the
     *      larger. The readers come in one `ClaimPools`, read once per claim.
     */
    function _nodeEpochReward(
        uint256 e,
        uint72 identityId,
        uint256 delegatorScore18,
        ClaimPools memory pools
    ) internal returns (uint256 epochReward) {
        uint256 nodeScore18 = randomSamplingStorage.getNodeEpochScore(e, identityId);
        if (nodeScore18 == 0) return 0;

        uint256 netNodeRewards;
        if (!convictionStorage.isOperatorFeeClaimedForEpoch(identityId, e)) {
            uint256 allNodesScore18 = randomSamplingStorage.getAllNodesEpochScore(e);
            if (allNodesScore18 > 0) {
                uint256 pool = epochStorage.getEpochPool(EPOCH_POOL_INDEX, e);
                if (address(pools.reductions) != address(0)) {
                    uint256 reduction = pools.reductions.epochReduction(e);
                    pool = pool > reduction ? pool - reduction : 0;
                }
                uint256 grossNodeRewards = (pool * nodeScore18) / allNodesScore18;
                if (e >= pools.qiFromEpoch) {
                    grossNodeRewards += pools.settlement.queryInferenceGross(e, identityId);
                }
                uint96 operatorFeeAmount = uint96(
                    (grossNodeRewards
                        * profileStorage.getOperatorFeePercentageByTimestampReverse(identityId, chronos.timestampForEpoch(e + 1) - 1))
                        / parametersStorage.maxOperatorFee()
                );
                netNodeRewards = grossNodeRewards - operatorFeeAmount;
                convictionStorage.setIsOperatorFeeClaimedForEpoch(identityId, e, true);
                convictionStorage.setNetNodeEpochRewards(identityId, e, netNodeRewards);
                // v4.0.0 — operator-fee balance lives on CSS now.
                convictionStorage.increaseOperatorFeeBalance(identityId, operatorFeeAmount);
            }
        } else {
            netNodeRewards = convictionStorage.getNetNodeEpochRewards(identityId, e);
        }

        if (delegatorScore18 > 0) {
            epochReward = (delegatorScore18 * netNodeRewards) / nodeScore18;
        }
    }

    /**
     * @dev The reward of `carry`, the position's score on the slot it points
     *      at, a node the position left by a redelegation or its token before
     *      a relock: that score's share of the slot node's reward for the
     *      carry's epoch (`_nodeEpochReward`). 0 for a carry that points at
     *      the position's own slot, (`identityId`, `delegatorKey`), which the
     *      caller reads once itself, as an A→B→A round trip leaves one. The
     *      claim of a position (`_claim`) and of a withdrawn one's epoch
     *      (`claimWithdrawnEpoch`) both pay carries through it.
     */
    function _carryReward(
        uint72 identityId,
        bytes32 delegatorKey,
        ClaimPools memory pools,
        ConvictionStakingStorage.RewardCarry memory carry
    ) internal returns (uint256) {
        if (carry.identityId == identityId && carry.delegatorKey == delegatorKey) return 0;
        uint256 score18 = randomSamplingStorage.getEpochNodeDelegatorScore(
            uint256(carry.epoch),
            carry.identityId,
            carry.delegatorKey
        );
        if (score18 == 0) return 0;
        return _nodeEpochReward(uint256(carry.epoch), carry.identityId, score18, pools);
    }

    /**
     * @dev 10.1.0 — the first epoch whose rewards take the query/inference pool
     *      (OT-RFC-27), its activation epoch, with the settlement the Hub holds
     *      now, which a claim reads each epoch's gross from. With no settlement
     *      in the Hub, or the activation epoch unset, no epoch takes the pool,
     *      and it returns `type(uint256).max`.
     */
    function _queryInferenceFrom() internal view returns (uint256 qiFromEpoch, QueryInferenceSettlement settlement) {
        settlement = queryInferenceSettlement();
        if (address(settlement) == address(0)) return (type(uint256).max, settlement);
        qiFromEpoch = settlement.queryInferenceStorage().activationEpoch();
        if (qiFromEpoch == 0) qiFromEpoch = type(uint256).max;
    }

    /// @dev 10.2.0 — what a claim reads beside `EpochStorage`, once per claim:
    ///      the query/inference pool's activation epoch and settlement
    ///      (`_queryInferenceFrom`), and the storage of the publishing pool's
    ///      reductions (`publishingPoolReductionStorage`). One memory record,
    ///      so the claim loop keeps one slot on the stack for the three.
    function _claimPools() internal view returns (ClaimPools memory pools) {
        (pools.qiFromEpoch, pools.settlement) = _queryInferenceFrom();
        pools.reductions = publishingPoolReductionStorage();
    }

    /**
     * @dev D26 — settle the delegator's score accumulator for `epoch` up to
     *      the latest on-chain proof. If the position lives on `identityId`,
     *      integrate using its current effective stake, splitting at
     *      `expiryTimestamp` when the boost transition lands inside `epoch`.
     *      Otherwise (redelegate to a different node, or migration baseline)
     *      just bump the delegator's cursor to the current last-value.
     */
    function _prepareForStakeChangeV10(
        uint256 epoch,
        uint256 tokenId,
        uint72 identityId
    ) internal returns (uint256 delegatorScore) {
        bytes32 delegatorKey = bytes32(tokenId);
        ConvictionStakingStorage.Position memory pos = convictionStorage.getPosition(tokenId);

        uint256 nodeScorePerStake36 = randomSamplingStorage.getEpochLastScorePerStake(identityId, epoch);
        uint256 currentDelegatorScore18 = randomSamplingStorage.getEpochNodeDelegatorScore(
            epoch,
            identityId,
            delegatorKey
        );
        uint256 lastSettled = randomSamplingStorage.getDelegatorLastSettledNodeEpochScorePerStake(
            epoch,
            identityId,
            delegatorKey
        );

        if (nodeScorePerStake36 == lastSettled) {
            return currentDelegatorScore18;
        }

        uint256 scoreEarned18 = 0;
        if (pos.identityId == identityId) {
            uint256 rawU = uint256(pos.raw);
            uint256 mult18 = uint256(pos.multiplier18);
            uint256 expiryTs = uint256(pos.expiryTimestamp);
            uint256 expiryEpoch = expiryTs == 0 ? 0 : chronos.epochAtTimestamp(expiryTs);
            uint256 effBoosted = (rawU * mult18) / SCALE18;
            uint256 effBase = rawU;

            scoreEarned18 = _delegatorIncrementForEpoch(
                epoch,
                identityId,
                nodeScorePerStake36,
                lastSettled,
                effBoosted,
                effBase,
                expiryTs,
                expiryEpoch
            );
        }

        if (scoreEarned18 > 0) {
            randomSamplingStorage.addToEpochNodeDelegatorScore(epoch, identityId, delegatorKey, scoreEarned18);
        }
        randomSamplingStorage.setDelegatorLastSettledNodeEpochScorePerStake(
            epoch,
            identityId,
            delegatorKey,
            nodeScorePerStake36
        );

        return currentDelegatorScore18 + scoreEarned18;
    }

    /**
     * @dev H2 — shared D26 expiry-split reward integration. Returns the
     *      delegator's earned score increment (18-decimals) across the
     *      settlement window `(lastSettled, current]` in epoch `epoch`,
     *      honoring the position's boost transition at `expiryTs`.
     *
     * Cases, in order:
     *   * `current <= lastSettled`       → nothing to integrate.
     *   * `expiryTs == 0`                → tier-0 rest state; no boost
     *                                      transition ever. Use `effBase`.
     *   * `epoch < expiryEpoch`          → boost fully active in epoch.
     *                                      Use `effBoosted`.
     *   * `epoch > expiryEpoch`          → boost already dropped for the
     *                                      whole epoch. Use `effBase`.
     *   * `epoch == expiryEpoch` with
     *     `effBoosted == effBase`        → M4: boost delta is zero (1x
     *                                      "locked" tier). Skip the
     *                                      binary search, integrate with
     *                                      `effBase`.
     *   * `epoch == expiryEpoch` with
     *     `effBoosted > effBase`         → one binary search into the
     *                                      epoch's checkpoint array gives
     *                                      scorePerStake strictly before the
     *                                      expiry second; integrate the
     *                                      left half at boosted rate and
     *                                      the right half at base rate.
     *                                      `scoreBeforeExpiry` below the
     *                                      delegator cursor collapses
     *                                      back to the base-rate path.
     */
    function _delegatorIncrementForEpoch(
        uint256 epoch,
        uint72 identityId,
        uint256 current,
        uint256 lastSettled,
        uint256 effBoosted,
        uint256 effBase,
        uint256 expiryTs,
        uint256 expiryEpoch
    ) internal view returns (uint256) {
        if (current <= lastSettled) return 0;

        if (expiryTs == 0 || epoch < expiryEpoch) {
            uint256 eff = expiryTs == 0 ? effBase : effBoosted;
            return (eff * (current - lastSettled)) / SCALE18;
        }
        if (epoch > expiryEpoch) {
            return (effBase * (current - lastSettled)) / SCALE18;
        }
        // epoch == expiryEpoch.
        if (effBoosted == effBase) {
            // M4 — degenerate tier (duration>0, mult==1x). No boost delta at
            //      expiry, so no split is needed and we skip the binary
            //      search.
            return (effBase * (current - lastSettled)) / SCALE18;
        }
        uint256 scoreBeforeExpiry = randomSamplingStorage.findScorePerStakeAt(
            identityId,
            epoch,
            uint40(expiryTs - 1)
        );
        if (scoreBeforeExpiry > lastSettled) {
            return
                (effBoosted * (scoreBeforeExpiry - lastSettled)) / SCALE18 +
                (effBase * (current - scoreBeforeExpiry)) / SCALE18;
        }
        return (effBase * (current - lastSettled)) / SCALE18;
    }
}
