import type { ethers } from 'ethers';
import { findReceiptEvent, receiptEvents, type ReceiptLogs } from '../_bootstrap/contracts.js';

export function registrationDepositMarkers(iface: ethers.Interface, logs: ReceiptLogs) {
  const waived = findReceiptEvent(iface, 'ContextGraphRegistrationDepositWaived', logs) !== null;
  const deposit = [...receiptEvents(iface, 'ContextGraphRegistrationDeposited', logs)].at(-1);
  return { waived, deposited: deposit !== undefined, depositedAmount: deposit?.amount ?? 0n };
}

export function createdContextGraphId(iface: ethers.Interface, logs: ReceiptLogs): bigint {
  return findReceiptEvent(iface, 'ContextGraphCreated', logs)?.contextGraphId ?? 0n;
}
