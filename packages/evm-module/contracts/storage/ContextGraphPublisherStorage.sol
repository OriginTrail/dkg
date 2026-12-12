// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {HubDependent} from "../abstract/HubDependent.sol";
import {INamed} from "../interfaces/INamed.sol";
import {IVersioned} from "../interfaces/IVersioned.sol";
import {IContextGraphPublisherStorage} from "../interfaces/IContextGraphPublisherStorage.sol";

/**
 * @title ContextGraphPublisherStorage
 * @notice OT-RFC-76: who may publish into each context graph. A Knowledge Asset
 *         enters a CURATED context graph only when its attested author (the high
 *         160 bits of its id, OT-RFC-43) is on that graph's list. The graph's
 *         owner, its curator and its participant roster get no implicit right,
 *         and a PCA plays no part: a PCA only pays.
 *
 *         This is a NEW standalone contract because ContextGraphStorage is
 *         frozen (non-proxy, it holds the graph NFTs) and its participant roster
 *         is the graph's READ list, which must stay separate from publishing.
 *
 *         Every write comes from the live ContextGraphs facade, resolved through
 *         the Hub on each call (the pattern of ContextGraphWaiverStorage), so a
 *         replaced facade loses write access in the same Hub transaction that
 *         swaps it. The facade decides who may change a list (the graph's NFT
 *         holder; the Hub only for the one-time fill of existing graphs).
 *
 *         A graph from before OT-RFC-76 has no list until one is written
 *         (`hasList`); until then the facade checks its authors against the
 *         list the fill will write.
 *
 *         Lookups and writes are constant-time: a position index sits next to
 *         each list, and removal moves the last entry into the gap.
 */
contract ContextGraphPublisherStorage is INamed, IVersioned, IContextGraphPublisherStorage, HubDependent {
    string private constant _NAME = "ContextGraphPublisherStorage";
    string private constant _VERSION = "1.0.0";

    /// @inheritdoc IContextGraphPublisherStorage
    uint256 public constant override MAX_PUBLISHERS = 64;

    /// @dev Written by direct index, never through a local storage pointer:
    ///      Slither does not follow such pointers and would report the lists
    ///      as never written (uninitialized-state, high).
    mapping(uint256 contextGraphId => address[]) private _publishers;
    /// @dev Position of each listed publisher in `_publishers`, plus one (0 = absent).
    mapping(uint256 contextGraphId => mapping(address publisher => uint256)) private _positionPlusOne;
    /// @dev Set by the first `addPublisher` of a graph and never cleared.
    mapping(uint256 contextGraphId => bool) private _hasList;

    /// @inheritdoc IContextGraphPublisherStorage
    bool public override existingGraphFillClosed;

    event ContextGraphPublisherAdded(uint256 indexed contextGraphId, address indexed publisher);
    event ContextGraphPublisherRemoved(uint256 indexed contextGraphId, address indexed publisher);
    event ExistingGraphFillClosed();

    /// @notice Only the live ContextGraphs facade may change a list.
    error OnlyContextGraphs(address caller);
    error ZeroPublisher(uint256 contextGraphId);
    error TooManyPublishers(uint256 contextGraphId, uint256 max);
    error ExistingGraphFillAlreadyClosed();

    constructor(address hubAddress) HubDependent(hubAddress) {}

    modifier onlyContextGraphs() {
        if (msg.sender != hub.getContractAddress("ContextGraphs")) {
            revert OnlyContextGraphs(msg.sender);
        }
        _;
    }

    function name() external pure virtual override returns (string memory) {
        return _NAME;
    }

    function version() external pure virtual override returns (string memory) {
        return _VERSION;
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function addPublisher(
        uint256 contextGraphId,
        address publisher
    ) external override onlyContextGraphs returns (bool added) {
        if (publisher == address(0)) revert ZeroPublisher(contextGraphId);
        if (_positionPlusOne[contextGraphId][publisher] != 0) return false;
        uint256 count = _publishers[contextGraphId].length;
        if (count >= MAX_PUBLISHERS) revert TooManyPublishers(contextGraphId, MAX_PUBLISHERS);
        if (count == 0) _hasList[contextGraphId] = true;
        _publishers[contextGraphId].push(publisher);
        _positionPlusOne[contextGraphId][publisher] = count + 1;
        emit ContextGraphPublisherAdded(contextGraphId, publisher);
        return true;
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function removePublisher(
        uint256 contextGraphId,
        address publisher
    ) external override onlyContextGraphs returns (bool removed) {
        uint256 position = _positionPlusOne[contextGraphId][publisher];
        if (position == 0) return false;
        uint256 lastPosition = _publishers[contextGraphId].length;
        if (position != lastPosition) {
            address moved = _publishers[contextGraphId][lastPosition - 1];
            _publishers[contextGraphId][position - 1] = moved;
            _positionPlusOne[contextGraphId][moved] = position;
        }
        _publishers[contextGraphId].pop();
        delete _positionPlusOne[contextGraphId][publisher];
        emit ContextGraphPublisherRemoved(contextGraphId, publisher);
        return true;
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function closeExistingGraphFill() external override onlyContextGraphs {
        if (existingGraphFillClosed) revert ExistingGraphFillAlreadyClosed();
        existingGraphFillClosed = true;
        emit ExistingGraphFillClosed();
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function hasList(uint256 contextGraphId) external view override returns (bool) {
        return _hasList[contextGraphId];
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function isPublisher(uint256 contextGraphId, address publisher) external view override returns (bool) {
        return _positionPlusOne[contextGraphId][publisher] != 0;
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function getPublishers(uint256 contextGraphId) external view override returns (address[] memory) {
        return _publishers[contextGraphId];
    }

    /// @inheritdoc IContextGraphPublisherStorage
    function publisherCount(uint256 contextGraphId) external view override returns (uint256) {
        return _publishers[contextGraphId].length;
    }
}
