// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {ContractStatus} from "./abstract/ContractStatus.sol";
import {IContextGraphPublisherStorage} from "./interfaces/IContextGraphPublisherStorage.sol";
import {IContextGraphWaiverStorage} from "./interfaces/IContextGraphWaiverStorage.sol";
import {IInitializable} from "./interfaces/IInitializable.sol";
import {INamed} from "./interfaces/INamed.sol";
import {IVersioned} from "./interfaces/IVersioned.sol";
import {ContextGraphStorage} from "./storage/ContextGraphStorage.sol";
import {KnowledgeAssetsLib} from "./libraries/KnowledgeAssetsLib.sol";
import {TokenLib} from "./libraries/TokenLib.sol";
import {ParametersStorage} from "./storage/ParametersStorage.sol";
import {ConvictionStakingStorage} from "./storage/ConvictionStakingStorage.sol";
import {EpochStorage} from "./storage/EpochStorage.sol";
import {Chronos} from "./storage/Chronos.sol";
import {CGWeightTreeStorage} from "./storage/CGWeightTreeStorage.sol";
import {ContextGraphValueStorage} from "./storage/ContextGraphValueStorage.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title ContextGraphs
 * @notice Stateless logic facade for Context Graph operations. Graph state lives in
 *         ContextGraphStorage (ERC-721 registry) and the publisher lists in
 *         ContextGraphPublisherStorage. This contract is replaceable via Hub.
 *
 * @dev OT-RFC-76 — a PCA only pays; each context graph names its own publishers.
 *
 *      Publishing (`KnowledgeAssetsLifecycle.publish` asks two questions):
 *        - `isAuthorizedPublisher(cg, sender)`: may this wallet SEND a publish
 *          into the graph? Any non-zero sender may, on an existing active graph.
 *          Who pays is decided by KAL from the sender alone (the graph's escrow
 *          for its NFT holder, the sender's own PCA, or the sender's TRAC).
 *        - `registerKnowledgeAsset(cg, kaId)`: the AUTHOR check. In a curated
 *          graph the KA's attested author (`kaId >> 96`, OT-RFC-43) MUST be on
 *          the graph's publisher list. Open graphs accept any author.
 *      Nobody is a publisher by default: the graph's owner, its curator and its
 *      participant roster publish only when they are on the list. No PCA lookup
 *      takes part in any authorization or governance decision.
 *
 *      Governance: only the holder of the graph's NFT edits its participant
 *      roster (the READ list) and its publisher list, and changes its publish
 *      policy or curator. The curator (`publishAuthority`) is a stored label
 *      that ContextGraphStorage still requires on a curated graph; it grants
 *      nothing. A transfer of the NFT changes neither list; the new holder may
 *      remove any entry.
 *
 *      A PCA account id given at creation only SPONSORS the graph: it is used to
 *      try the OT-RFC-53 registration-deposit waiver and is never stored as the
 *      graph's curator (the graph stores account id 0).
 *
 *      Graphs that existed before OT-RFC-76 have no list until one is written.
 *      Until then a curated one is checked against the list the fill will write:
 *      its current owner, then its roster, up to the cap; never a PCA. After the
 *      switch the Hub writes these lists in bounded batches
 *      (`fillExistingGraphPublishers`), adds the audited extras
 *      (`addExistingGraphPublishers`) and closes the fill
 *      (`closeExistingGraphFill`). The owner's first change to either list or to
 *      the publish policy writes the graph's list first.
 *
 *      The legacy `addBatchToContextGraph` attestation / inclusion-proof path is
 *      REMOVED (closes audit H2). Per-CG hosting committees and per-CG quorum
 *      were removed in SPEC_CG_MEMORY_MODEL: every CG is hosted by the sharding
 *      table at publish time, and the ACK quorum is the system parameter
 *      `parametersStorage.minimumRequiredSignatures()`.
 */
contract ContextGraphs is INamed, IVersioned, ContractStatus, IInitializable, ReentrancyGuard {
    string private constant _NAME = "ContextGraphs";
    string private constant _VERSION = "10.1.0";

    ContextGraphStorage public contextGraphStorage;
    /// @notice OT-RFC-76 publisher lists (who may author into a curated graph).
    IContextGraphPublisherStorage public contextGraphPublisherStorage;

    // OT-RFC-53 — refs for the registration-deposit escrow. The deposit is
    // pulled into the CSS vault at creation and credited to the staker reward
    // pool (via EpochStorage) when consumed by publishing or swept by admin.
    IERC20 public tokenContract;
    ParametersStorage public parametersStorage;
    ConvictionStakingStorage public convictionStakingStorage;
    EpochStorage public epochStorage;
    Chronos public chronos;

    /// @notice Arguments of `createContextGraphWithPublishers`.
    /// @param participantAgents Read roster: no zeros, no duplicates (checked by storage).
    /// @param publishers        Initial publisher list (KA authors). Required non-empty
    ///                          for a curated graph; kept but unused while the graph is open.
    /// @param metadataBatchId   Batch ID describing the CG metadata (0 if none).
    /// @param accessPolicy      0 = public/discoverable, 1 = private.
    /// @param publishPolicy     0 = curated, 1 = open.
    /// @param sponsorAccountId  PCA that sponsors the graph (registration-deposit
    ///                          waiver only), or 0. Never stored on the graph.
    /// @param nameHash          OT-RFC-38 stable wire identifier, or bytes32(0).
    struct CreateContextGraphParams {
        address[] participantAgents;
        address[] publishers;
        uint256 metadataBatchId;
        uint8 accessPolicy;
        uint8 publishPolicy;
        uint256 sponsorAccountId;
        bytes32 nameHash;
    }

    /// @notice Emitted when a CG registration deposit is pulled at creation.
    event ContextGraphRegistrationDeposited(
        uint256 indexed contextGraphId,
        address indexed payer,
        uint96 amount
    );

    /// @notice OT-RFC-53: emitted when the registration deposit is WAIVED because
    ///         the CG is sponsored by a PCA the creator owns or is a registered
    ///         agent of. The PCA's locked commitment is the anti-spam stake; the
    ///         CG carries no own escrow. Under OT-RFC-76 `accountId` is the
    ///         sponsor only: it gives no right in the graph.
    event ContextGraphRegistrationDepositWaived(
        uint256 indexed contextGraphId,
        uint256 indexed accountId,
        address indexed creator
    );

    /// @notice Emitted when an admin sweeps a CG's residual escrow to the pool.
    event ContextGraphEscrowSwept(uint256 indexed contextGraphId, uint96 amount);

    /// @notice OT-RFC-76: when a pre-OT-RFC-76 graph's list was written (by the
    ///         fill or by its owner's first change), its roster did not fit; its
    ///         owner was listed and the roster only up to the cap.
    event ExistingGraphPublisherFillTruncated(uint256 indexed contextGraphId);

    /// @notice A curated graph's KA must be authored by a listed publisher.
    error AuthorNotContextGraphPublisher(uint256 contextGraphId, address author);
    /// @notice A curated graph cannot be created, or switched to curated, with
    ///         an empty publisher list (0 = the graph is being created).
    error EmptyPublisherList(uint256 contextGraphId);
    /// @notice The one-time fill of existing graphs is closed.
    error ExistingGraphFillClosed();

    constructor(address hubAddress) ContractStatus(hubAddress) {}

    function initialize() public onlyHub {
        contextGraphStorage = ContextGraphStorage(
            hub.getAssetStorageAddress("ContextGraphStorage")
        );
        // OT-RFC-76: a hard dependency. Publishing into a curated graph is
        // decided by this list alone, so the facade must not initialize
        // without it (`getContractAddress` reverts for an unregistered name).
        contextGraphPublisherStorage = IContextGraphPublisherStorage(
            hub.getContractAddress("ContextGraphPublisherStorage")
        );
        // OT-RFC-53 deposit stack — resolve EACH dependency through a tolerant,
        // individually-catchable Hub lookup (`getContractAddress` reverts for an
        // unregistered name). The feature is enabled ONLY when the WHOLE stack
        // resolves; any missing dependency leaves every ref zero and the deposit
        // disabled (`_chargeOrWaiveRegistrationDeposit` guards on
        // `parametersStorage != 0`). This keeps ContextGraphs deployable on
        // partial fixtures/upgrades without declaring the economic stack as hard
        // deploy dependencies, and avoids the prior bug where a `try` over only
        // the first lookup let a later lookup (Token/CSS/Epoch/Chronos) revert
        // uncaught.
        address ps = _tryResolveContract("ParametersStorage");
        address tok = _tryResolveContract("Token");
        address css = _tryResolveContract("ConvictionStakingStorage");
        address es = _tryResolveContract("EpochStorageV8");
        address chr = _tryResolveContract("Chronos");
        if (ps != address(0) && tok != address(0) && css != address(0) && es != address(0) && chr != address(0)) {
            parametersStorage = ParametersStorage(ps);
            tokenContract = IERC20(tok);
            convictionStakingStorage = ConvictionStakingStorage(css);
            epochStorage = EpochStorage(es);
            chronos = Chronos(chr);
        }
    }

    /// @dev Tolerant single-contract Hub lookup: returns address(0) instead of
    ///      reverting when the name is unregistered. Used to resolve the
    ///      OT-RFC-53 deposit stack so a partial deployment disables the feature
    ///      rather than bricking initialize().
    function _tryResolveContract(string memory contractName) internal view returns (address) {
        try hub.getContractAddress(contractName) returns (address a) {
            return a;
        } catch {
            return address(0);
        }
    }

    function name() public pure virtual returns (string memory) {
        return _NAME;
    }

    function version() external pure virtual returns (string memory) {
        return _VERSION;
    }

    // --- Creation ---

    /**
     * @notice Create a new context graph with its publisher list. Mints the
     *         graph's ERC-721 to msg.sender, who becomes its owner and curator
     *         label (curated graphs).
     * @return contextGraphId Newly assigned context graph ID (= ERC-721 token ID)
     *
     * @dev Only the keys in `params.publishers` may author KAs into a curated
     *      graph; the creator is not added implicitly. Hosts and ACK quorum are
     *      network-level concerns (sharding table, `minimumRequiredSignatures`).
     */
    function createContextGraphWithPublishers(
        CreateContextGraphParams calldata params
    ) external nonReentrant returns (uint256 contextGraphId) {
        bool curated = params.publishPolicy == 0;
        if (curated && params.publishers.length == 0) revert EmptyPublisherList(0);

        contextGraphId = contextGraphStorage.createContextGraph(
            msg.sender,
            params.participantAgents,
            params.metadataBatchId,
            params.accessPolicy,
            params.publishPolicy,
            curated ? msg.sender : address(0),
            0,
            params.nameHash
        );

        IContextGraphPublisherStorage list = contextGraphPublisherStorage;
        for (uint256 i; i < params.publishers.length; ) {
            list.addPublisher(contextGraphId, params.publishers[i]);
            unchecked {
                ++i;
            }
        }

        _chargeOrWaiveRegistrationDeposit(contextGraphId, params.sponsorAccountId);
    }

    /**
     * @notice Create a new context graph (pre-OT-RFC-76 signature, kept so
     *         existing nodes keep working). Mints an ERC-721 to msg.sender.
     * @param participantAgents         Read roster (no zeros, no dups)
     * @param metadataBatchId           Batch ID describing the CG metadata (0 if none)
     * @param accessPolicy              0 = public/discoverable, 1 = private
     * @param publishPolicy             0 = curated, 1 = open
     * @param publishAuthority          Curator label (curated; zero defaults to msg.sender). Must be zero when open.
     * @param publishAuthorityAccountId SPONSOR PCA (deposit waiver only), or 0. Never stored on the graph.
     * @param nameHash                  OT-RFC-38 stable wire identifier, or bytes32(0)
     * @return contextGraphId           Newly assigned context graph ID (= ERC-721 token ID)
     *
     * @dev Deprecated in favor of `createContextGraphWithPublishers`. A curated
     *      graph's publisher list starts with what old clients publish from:
     *      the sender, the curator argument when no PCA id is given (an old
     *      client in PCA mode passes the PCA's owner there, which must not
     *      become a publisher), and the create-time roster (nodes since 10.0.24
     *      put their separate author key on it). The list is capped at
     *      `MAX_PUBLISHERS` and the call reverts above it.
     */
    function createContextGraph(
        address[] calldata participantAgents,
        uint256 metadataBatchId,
        uint8 accessPolicy,
        uint8 publishPolicy,
        address publishAuthority,
        uint256 publishAuthorityAccountId,
        bytes32 nameHash
    ) external nonReentrant returns (uint256 contextGraphId) {
        // Friendly default for curated CGs: a zero curator means msg.sender.
        address curator = publishAuthority;
        if (publishPolicy == 0 && curator == address(0)) {
            curator = msg.sender;
        }

        contextGraphId = contextGraphStorage.createContextGraph(
            msg.sender,
            participantAgents,
            metadataBatchId,
            accessPolicy,
            publishPolicy,
            curator,
            0,
            nameHash
        );

        if (publishPolicy == 0) {
            IContextGraphPublisherStorage list = contextGraphPublisherStorage;
            list.addPublisher(contextGraphId, msg.sender);
            if (publishAuthorityAccountId == 0) {
                list.addPublisher(contextGraphId, curator);
            }
            for (uint256 i; i < participantAgents.length; ) {
                list.addPublisher(contextGraphId, participantAgents[i]);
                unchecked {
                    ++i;
                }
            }
        }

        _chargeOrWaiveRegistrationDeposit(contextGraphId, publishAuthorityAccountId);
    }

    /// @dev OT-RFC-53 anti-spam registration deposit, held as the CG's prepaid
    ///      publishing escrow. Skipped when ParametersStorage is unresolved
    ///      (deposit feature off) or the param is 0 (dormant default).
    ///
    ///      WAIVER (quota-bounded): a CG sponsored by a PCA the creator owns or
    ///      is a registered agent of can skip the deposit — but only up to the
    ///      PCA's per-PCA quota (committedTRAC / deposit), enforced in
    ///      ContextGraphWaiverStorage. So N deposit-free CGs still cost N×deposit
    ///      of LOCKED PCA commitment, a sub-floor or dust PCA gets none, and a
    ///      single PCA cannot mint unlimited free CGs. A waived CG carries no
    ///      escrow. The sponsor gets no right in the graph (OT-RFC-76).
    function _chargeOrWaiveRegistrationDeposit(uint256 contextGraphId, uint256 sponsorAccountId) internal {
        if (address(parametersStorage) == address(0)) return;
        uint96 deposit = parametersStorage.contextGraphRegistrationDeposit();
        if (deposit == 0) return;
        if (_tryWaiveRegistrationDeposit(sponsorAccountId, deposit)) {
            emit ContextGraphRegistrationDepositWaived(contextGraphId, sponsorAccountId, msg.sender);
        } else {
            _pullRegistrationDeposit(contextGraphId, deposit);
        }
    }

    /// @dev OT-RFC-53 deposit waiver. Delegates eligibility + the per-PCA quota
    ///      to ContextGraphWaiverStorage (co-located with its counter, off this
    ///      contract's bytecode budget). The storage contract verifies the PCA
    ///      is active/backed, meets the governance stake floor, that `msg.sender`
    ///      (the CG creator) owns or is a registered agent of the PCA, and that
    ///      the PCA's quota isn't exhausted — consuming one quota slot when it
    ///      returns true. Resolved fresh via the Hub; fails CLOSED (charge the
    ///      deposit) on any resolution/call failure.
    function _tryWaiveRegistrationDeposit(uint256 accountId, uint96 deposit) internal returns (bool) {
        if (accountId == 0) return false;
        address waiverAddr = address(0);
        try hub.getContractAddress("ContextGraphWaiverStorage") returns (address addr) {
            waiverAddr = addr;
        } catch {
            return false;
        }
        if (waiverAddr == address(0)) return false;
        try IContextGraphWaiverStorage(waiverAddr).tryConsumeWaiver(accountId, msg.sender, deposit) returns (bool waived) {
            return waived;
        } catch {
            return false;
        }
    }

    // -----------------------------------------------------------------------
    // OT-RFC-53 — registration-deposit pull + admin sweep
    // -----------------------------------------------------------------------

    /// @dev Pulls the full `deposit` TRAC (GROSS) from the creator into the CSS
    ///      vault and records it as the CG's escrow. No treasury fee is skimmed
    ///      HERE (at deposit) — the deposit is escrowed gross. The protocol
    ///      treasury fee is instead taken per-publish at CONSUME, on the escrow
    ///      actually spent (`KnowledgeAssetsLifecycle._chargeEscrowTreasuryFee`),
    ///      at parity with the wallet path's `_addTokens` — so escrow-funded
    ///      publishing is not a fee loophole, and an unspent or admin-swept
    ///      deposit owes no fee. The escrow is later spent on publishing or swept
    ///      by admin — never cash-refunded.
    function _pullRegistrationDeposit(uint256 contextGraphId, uint96 deposit) internal {
        IERC20 token = tokenContract;
        uint256 allowance = token.allowance(msg.sender, address(this));
        if (allowance < deposit) {
            revert TokenLib.TooLowAllowance(address(token), allowance, deposit);
        }
        if (token.balanceOf(msg.sender) < deposit) {
            revert TokenLib.TooLowBalance(address(token), token.balanceOf(msg.sender), deposit);
        }
        // The deposit is escrowed GROSS in the CSS vault and tracked gross, so the
        // consume path subtracts it directly from the gross publish cost (no
        // net-vs-gross mismatch). The protocol treasury fee is NOT skimmed at
        // deposit; it is taken at CONSUME on the escrow actually spent, via
        // `KnowledgeAssetsLifecycle._chargeEscrowTreasuryFee` (parity with the
        // wallet path's `_addTokens`). Charging at consume — not deposit — keeps
        // the fee on real publishing: an unspent or admin-swept deposit owes none.
        if (!token.transferFrom(msg.sender, address(convictionStakingStorage), deposit)) {
            revert TokenLib.TransferFailed();
        }
        contextGraphStorage.setRegistrationEscrow(contextGraphId, deposit);
        emit ContextGraphRegistrationDeposited(contextGraphId, msg.sender, deposit);
    }

    /// @notice Admin: RETIRE a CG and reclaim its residual registration escrow
    ///         into the staker reward pool (current epoch). For abandoned / spam
    ///         CGs whose deposit was never spent on publishing. Deactivation is
    ///         ATOMIC with the sweep, so this can never silently drain an ACTIVE
    ///         CG owner's prepaid publishing budget while leaving the CG live —
    ///         sweeping a CG is retiring it. The TRAC is already in the CSS vault,
    ///         so this only deactivates, credits the epoch pool, and clears the
    ///         per-CG accounting. Never refunds to the depositor.
    function sweepContextGraphEscrow(uint256 contextGraphId) external onlyHubOwner {
        // RandomSampling invariant (RS leaf-zeroing mandate, see RandomSampling.sol):
        // retiring a CG must not strand its sampling weight. Settle the CG's leaf to
        // its TRUE current value first — an abandoned/expired CG (this sweep's target)
        // settles to 0, so any stale leaf is zeroed before deactivation. A CG that
        // still holds LIVE value is REFUSED: deactivating a weighted CG strands its
        // leaf, and past MAX_CG_RETRIES RandomSampling reverts challenge selection.
        // Gated on the sampling stack being deployed — always true in production; a
        // minimal deploy without CGWeightTreeStorage has no sampling weight to strand.
        // Storages resolved at call time (admin-only path; no cached binding to stale).
        if (hub.isContract("CGWeightTreeStorage")) {
            CGWeightTreeStorage(hub.getContractAddress("CGWeightTreeStorage")).settle(contextGraphId);
            if (
                ContextGraphValueStorage(hub.getContractAddress("ContextGraphValueStorage"))
                    .getCurrentCGValue(contextGraphId) != 0
            ) {
                revert KnowledgeAssetsLib.InvalidContextGraphConfig("CG has live value");
            }
        }
        // Atomic retire-then-reclaim: deactivate first so a live CG's prepaid
        // budget can't be drained out from under its owner while the CG stays
        // active (otReviewAgent finding). An already-inactive CG is swept as-is.
        if (contextGraphStorage.isContextGraphActive(contextGraphId)) {
            contextGraphStorage.deactivateContextGraph(contextGraphId);
        }
        uint96 swept = contextGraphStorage.clearRegistrationEscrow(contextGraphId);
        if (swept == 0) {
            revert KnowledgeAssetsLib.InvalidContextGraphConfig("no escrow");
        }
        uint256 currentEpoch = chronos.getCurrentEpoch();
        epochStorage.addTokensToEpochRange(1, currentEpoch, currentEpoch, swept);
        emit ContextGraphEscrowSwept(contextGraphId, swept);
    }

    // --- Governance (graph NFT holder only) ---

    modifier onlyContextGraphOwner(uint256 contextGraphId) {
        if (contextGraphStorage.getContextGraphOwner(contextGraphId) != msg.sender) {
            revert KnowledgeAssetsLib.NotContextGraphOwner(contextGraphId, msg.sender);
        }
        _;
    }

    /// @notice Change the publish policy and the curator label. The publisher
    ///         list is not changed (a pre-OT-RFC-76 graph's list is written
    ///         first). A non-zero account id is refused (a PCA is no longer a
    ///         curator type), and switching to curated needs a non-empty
    ///         publisher list.
    function updatePublishPolicy(
        uint256 contextGraphId,
        uint8 publishPolicy,
        address publishAuthority,
        uint256 publishAuthorityAccountId
    ) external onlyContextGraphOwner(contextGraphId) {
        if (publishAuthorityAccountId != 0) {
            revert KnowledgeAssetsLib.InvalidContextGraphConfig("PCA curator removed");
        }
        _settleLegacyList(contextGraphId);
        if (publishPolicy == 0 && contextGraphPublisherStorage.publisherCount(contextGraphId) == 0) {
            revert EmptyPublisherList(contextGraphId);
        }
        contextGraphStorage.updatePublishPolicy(contextGraphId, publishPolicy, publishAuthority, 0);
    }

    /// @notice Change the curator label. It grants nothing; the publisher list
    ///         is not touched. Passing account id 0 also clears a pre-OT-RFC-76
    ///         PCA account id stored on the graph.
    function updatePublishAuthority(
        uint256 contextGraphId,
        address newAuthority,
        uint256 newAuthorityAccountId
    ) external onlyContextGraphOwner(contextGraphId) {
        if (newAuthorityAccountId != 0) {
            revert KnowledgeAssetsLib.InvalidContextGraphConfig("PCA curator removed");
        }
        contextGraphStorage.updatePublishAuthority(contextGraphId, newAuthority, 0);
    }

    /// @notice Add a key to the graph's READ roster (owner only). A
    ///         pre-OT-RFC-76 graph's publisher list is written first, so a
    ///         roster change never changes who may publish.
    function addParticipantAgent(
        uint256 contextGraphId,
        address agent
    ) external onlyContextGraphOwner(contextGraphId) {
        _settleLegacyList(contextGraphId);
        contextGraphStorage.addParticipantAgent(contextGraphId, agent);
    }

    /// @notice Remove a key from the graph's READ roster (owner only). A
    ///         pre-OT-RFC-76 graph's publisher list is written first.
    function removeParticipantAgent(
        uint256 contextGraphId,
        address agent
    ) external onlyContextGraphOwner(contextGraphId) {
        _settleLegacyList(contextGraphId);
        contextGraphStorage.removeParticipantAgent(contextGraphId, agent);
    }

    /// @notice Add authors to the graph's publisher list (owner only). Already
    ///         listed keys are skipped; the zero address and growth past
    ///         `MAX_PUBLISHERS` revert. A pre-OT-RFC-76 graph's list is
    ///         written first.
    function addPublishers(
        uint256 contextGraphId,
        address[] calldata publishers
    ) external onlyContextGraphOwner(contextGraphId) {
        _settleLegacyList(contextGraphId);
        IContextGraphPublisherStorage list = contextGraphPublisherStorage;
        for (uint256 i; i < publishers.length; ) {
            list.addPublisher(contextGraphId, publishers[i]);
            unchecked {
                ++i;
            }
        }
    }

    /// @notice Remove authors from the graph's publisher list (owner only).
    ///         Keys that are not listed are skipped. An empty list freezes a
    ///         curated graph: nobody can publish into it. A pre-OT-RFC-76
    ///         graph's list is written first.
    function removePublishers(
        uint256 contextGraphId,
        address[] calldata publishers
    ) external onlyContextGraphOwner(contextGraphId) {
        _settleLegacyList(contextGraphId);
        IContextGraphPublisherStorage list = contextGraphPublisherStorage;
        for (uint256 i; i < publishers.length; ) {
            list.removePublisher(contextGraphId, publishers[i]);
            unchecked {
                ++i;
            }
        }
    }

    /// @notice The graph's publisher list. For a curated graph from before
    ///         OT-RFC-76 whose list is not written yet, the list the fill will
    ///         write, which is what the author check uses until then.
    function getPublishers(uint256 contextGraphId) external view returns (address[] memory) {
        if (_isUnwrittenLegacyList(contextGraphId)) {
            (address[] memory legacy, ) = _legacyPublishers(contextGraphId);
            return legacy;
        }
        return contextGraphPublisherStorage.getPublishers(contextGraphId);
    }

    // --- OT-RFC-76 fill of the graphs that existed before it ---

    /**
     * @notice Write the list of every curated graph in `[fromId, toId]` that
     *         existed before OT-RFC-76 and has none yet: its current owner, then
     *         its current roster, up to the cap (`_legacyPublishers`). Hub only,
     *         until `closeExistingGraphFill`.
     * @dev Run after the switch, in as many bounded transactions as the chain's
     *      gas limit needs: graphs that have a list are skipped, so batches can
     *      be repeated or overlap. Until its list is written a graph's author
     *      check already uses that list, so the batches change nobody's rights.
     */
    function fillExistingGraphPublishers(uint256 fromId, uint256 toId) external onlyHub {
        if (contextGraphPublisherStorage.existingGraphFillClosed()) revert ExistingGraphFillClosed();
        uint256 latestId = contextGraphStorage.getLatestContextGraphId();
        if (toId > latestId) toId = latestId;
        if (fromId == 0) fromId = 1;
        for (uint256 id = fromId; id <= toId; ) {
            _settleLegacyList(id);
            unchecked {
                ++id;
            }
        }
    }

    /// @notice Audited extras for unwritten legacy curated graphs only. Submit
    ///         all extras for a graph together, before the fill or owner edits
    ///         write its list. The graph's owner and roster keep their place.
    function addExistingGraphPublishers(
        uint256[] calldata contextGraphIds,
        address[] calldata publishers
    ) external onlyHub {
        IContextGraphPublisherStorage list = contextGraphPublisherStorage;
        if (list.existingGraphFillClosed()) revert ExistingGraphFillClosed();
        if (contextGraphIds.length != publishers.length) {
            revert KnowledgeAssetsLib.InvalidContextGraphConfig("length mismatch");
        }
        uint256 latestId = contextGraphStorage.getLatestContextGraphId();
        // Validate every target before writing any list. Several entries in
        // this batch may name the same graph, including non-adjacent entries.
        for (uint256 i; i < contextGraphIds.length; ) {
            uint256 id = contextGraphIds[i];
            if (id == 0 || id > latestId) {
                revert KnowledgeAssetsLib.InvalidContextGraphConfig("unknown context graph");
            }
            if (!_isUnwrittenLegacyList(id)) {
                revert KnowledgeAssetsLib.InvalidContextGraphConfig("not an unwritten legacy graph");
            }
            unchecked {
                ++i;
            }
        }
        for (uint256 i; i < contextGraphIds.length; ) {
            uint256 id = contextGraphIds[i];
            _settleLegacyList(id);
            list.addPublisher(id, publishers[i]);
            unchecked {
                ++i;
            }
        }
    }

    /// @notice Close the fill for good (Hub only), once every batch has run. A
    ///         graph still without a list keeps the owner-and-roster list until
    ///         its owner's first change writes it.
    function closeExistingGraphFill() external onlyHub {
        contextGraphPublisherStorage.closeExistingGraphFill();
    }

    /// @dev A curated graph with no list yet. Only a graph from before OT-RFC-76
    ///      can be one: a curated graph is created with at least one publisher,
    ///      only this facade creates graphs or switches them to curated, and
    ///      switching needs a non-empty list. Unknown ids are not.
    function _isUnwrittenLegacyList(uint256 contextGraphId) internal view returns (bool) {
        if (contextGraphId == 0 || contextGraphId > contextGraphStorage.getLatestContextGraphId()) return false;
        if (contextGraphPublisherStorage.hasList(contextGraphId)) return false;
        (uint8 policy, ) = contextGraphStorage.getPublishPolicy(contextGraphId);
        return policy == 0;
    }

    /// @dev The list the fill writes for a graph from before OT-RFC-76: its
    ///      current owner, then its roster in order (the owner only once), up to
    ///      `MAX_PUBLISHERS`. `truncated` is true when roster entries were left out.
    function _legacyPublishers(
        uint256 contextGraphId
    ) internal view returns (address[] memory publishers, bool truncated) {
        address owner = contextGraphStorage.getContextGraphOwner(contextGraphId);
        address[] memory roster = contextGraphStorage.getParticipantAgents(contextGraphId);
        uint256 others = 0;
        for (uint256 i; i < roster.length; ) {
            if (roster[i] != owner) ++others;
            unchecked {
                ++i;
            }
        }
        uint256 room = contextGraphPublisherStorage.MAX_PUBLISHERS() - 1;
        truncated = others > room;
        uint256 taken = truncated ? room : others;
        publishers = new address[](taken + 1);
        publishers[0] = owner;
        uint256 next = 1;
        for (uint256 i; next <= taken; ) {
            if (roster[i] != owner) {
                publishers[next] = roster[i];
                ++next;
            }
            unchecked {
                ++i;
            }
        }
    }

    /// @dev Write the list of a curated graph from before OT-RFC-76 that has
    ///      none yet (`_legacyPublishers`). No-op for every other graph.
    function _settleLegacyList(uint256 contextGraphId) internal {
        if (!_isUnwrittenLegacyList(contextGraphId)) return;
        (address[] memory publishers, bool truncated) = _legacyPublishers(contextGraphId);
        IContextGraphPublisherStorage list = contextGraphPublisherStorage;
        for (uint256 i; i < publishers.length; ) {
            list.addPublisher(contextGraphId, publishers[i]);
            unchecked {
                ++i;
            }
        }
        if (truncated) emit ExistingGraphPublisherFillTruncated(contextGraphId);
    }

    // --- Publish authorization ---

    /**
     * @notice May `publisher` SEND a publish into the graph? (OT-RFC-76: any
     *         non-zero sender may, on an existing active graph.)
     * @dev The KA's author is checked in `registerKnowledgeAsset`; the sender
     *      only pays, and KAL decides who pays from the sender alone. Kept with
     *      its pre-OT-RFC-76 ABI because KAL and nodes call it.
     */
    function isAuthorizedPublisher(
        uint256 contextGraphId,
        address publisher
    ) external view returns (bool) {
        return publisher != address(0) && _isLiveContextGraph(contextGraphId);
    }

    /**
     * @notice May a KA authored by `author` enter the graph? Open graph: any
     *         non-zero author. Curated graph: only an author on its publisher
     *         list (for a pre-OT-RFC-76 graph not written yet, the list the fill
     *         will write). Nodes call it before collecting ACKs.
     */
    function isAuthorizedAuthor(uint256 contextGraphId, address author) external view returns (bool) {
        if (author == address(0) || !_isLiveContextGraph(contextGraphId)) return false;
        (uint8 policy, ) = contextGraphStorage.getPublishPolicy(contextGraphId);
        if (policy == 1) return true;
        return _isListedAuthor(contextGraphId, author);
    }

    /// @dev The author check of a curated graph. The listed-author path reads
    ///      one slot; the fallback for a pre-OT-RFC-76 graph without a list
    ///      reads its owner and roster.
    function _isListedAuthor(uint256 contextGraphId, address author) internal view returns (bool) {
        if (contextGraphPublisherStorage.isPublisher(contextGraphId, author)) return true;
        if (!_isUnwrittenLegacyList(contextGraphId)) return false;
        (address[] memory publishers, ) = _legacyPublishers(contextGraphId);
        for (uint256 i; i < publishers.length; ) {
            if (publishers[i] == author) return true;
            unchecked {
                ++i;
            }
        }
        return false;
    }

    function _isLiveContextGraph(uint256 contextGraphId) internal view returns (bool) {
        if (contextGraphId == 0 || contextGraphId > contextGraphStorage.getLatestContextGraphId()) {
            return false;
        }
        return contextGraphStorage.isContextGraphActive(contextGraphId);
    }

    // --- KA registration (publish flow entry point) ---

    /**
     * @notice Bind a Knowledge Asset to a Context Graph via the facade, enforcing
     *         the OT-RFC-76 author check.
     * @dev KAL's `publish` is the only path that binds a KA to a graph and it
     *      calls this right after the mint, in the same transaction. Under
     *      OT-RFC-43 the KA id carries its attested author in its high 160
     *      bits (`DKGKnowledgeAssets` reverts `KaIdNamespaceMismatch`
     *      otherwise), so a curated graph refuses any KA whose author is not
     *      on its publisher list (`_isListedAuthor`). `onlyContracts`-gated:
     *      KAL is the caller.
     */
    function registerKnowledgeAsset(
        uint256 contextGraphId,
        uint256 kaId
    ) external onlyContracts {
        (uint8 policy, ) = contextGraphStorage.getPublishPolicy(contextGraphId);
        if (policy == 0) {
            address author = address(uint160(kaId >> 96));
            if (!_isListedAuthor(contextGraphId, author)) {
                revert AuthorNotContextGraphPublisher(contextGraphId, author);
            }
        }
        contextGraphStorage.registerKnowledgeAssetToContextGraph(contextGraphId, kaId);
    }
}
