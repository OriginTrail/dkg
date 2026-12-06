// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

/// @title IContextGraphPublisherStorage
/// @notice OT-RFC-76: the publisher list of each context graph. A Knowledge Asset
///         enters a curated context graph only when its author is on that graph's
///         list. Only the live `ContextGraphs` facade writes it.
interface IContextGraphPublisherStorage {
    /// @notice The most publishers one context graph can list.
    function MAX_PUBLISHERS() external view returns (uint256);

    /// @notice True once the one-time fill of the graphs that existed before
    ///         OT-RFC-76 has been closed; it can never run again.
    function existingGraphFillClosed() external view returns (bool);

    /// @notice Adds `publisher` to the list of `contextGraphId`.
    /// @return added False when `publisher` was already listed.
    function addPublisher(uint256 contextGraphId, address publisher) external returns (bool added);

    /// @notice Removes `publisher` from the list of `contextGraphId`.
    /// @return removed False when `publisher` was not listed.
    function removePublisher(uint256 contextGraphId, address publisher) external returns (bool removed);

    /// @notice Closes the one-time fill of the existing graphs for good.
    function closeExistingGraphFill() external;

    function isPublisher(uint256 contextGraphId, address publisher) external view returns (bool);

    function getPublishers(uint256 contextGraphId) external view returns (address[] memory);

    function publisherCount(uint256 contextGraphId) external view returns (uint256);
}
