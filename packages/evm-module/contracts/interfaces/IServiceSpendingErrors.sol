// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

/**
 * @title IServiceSpendingErrors
 * @notice Errors of Conviction Account service spending (OT-RFC-27) that more
 *         than one contract reverts with: {PublishingConviction}, inside
 *         `coverServiceCost`, and the `ServiceSubscriptions` logic that calls
 *         it and checks the same conditions first.
 *
 *         One declaration makes the compiler keep both sides on the same
 *         selectors, in the pattern of {IPublishingConvictionErrors}.
 */
interface IServiceSpendingErrors {
    /// @notice `ParametersStorage.protocolTreasury()` is non-zero, so service
    ///         spending is paused. PublishingConviction 10.0.8 to 10.4.0 and
    ///         ServiceSubscriptions 1.0.0 to 1.4.0 raise it: under them a
    ///         service spend carries no treasury fee and must move no TRAC.
    ///         From PublishingConviction 10.5.0 and ServiceSubscriptions 1.5.0
    ///         a service spend pays the treasury fee instead, and nothing
    ///         raises it. It stays declared, so the ABI is unchanged.
    error ServiceFundingPausedTreasuryWired(address treasury);

    /// @notice `coverServiceCost` was called with a value of 0.
    error ZeroServiceValue();

    /// @notice PublishingConviction 10.0.8 or 10.1.0 booked the account's whole
    ///         base allowance to the staker pool up front (`lastSettledWindow
    ///         == lockDurationEpochs` while its lock is live), so its base
    ///         cannot pay for services: the money would be counted in the
    ///         staker pool and in the query/inference pool alike. It still
    ///         publishes. PublishingConviction 10.2.0 and ServiceSubscriptions
    ///         1.2.0 refuse such an account's services with it; from
    ///         PublishingConviction 10.4.0 and ServiceSubscriptions 1.4.0 the
    ///         account pays for services from its base up to the cap per
    ///         window, which `ServiceSpendingStorage` records as moved from
    ///         the staker pool, and then from its top-up buffer, and nothing
    ///         raises it. It stays declared, so the ABI is unchanged.
    error EmissionAlreadyScheduled(uint256 accountId);
}
