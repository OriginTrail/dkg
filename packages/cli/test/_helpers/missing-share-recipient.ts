// SPDX-License-Identifier: Apache-2.0
// A distinctive upstream error for testing verbatim forwarding at both boundaries.
export const recipient = '0x1234567890123456789012345678901234567890';
export const recovery = 'Refresh the test recipient profile and retry the pending share.';
export const missingRecipient = 'Missing public encryption key for DKG agent ' + recipient + '. ' + recovery;
