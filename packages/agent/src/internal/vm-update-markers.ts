// Shared implementation markers for direct and queued VM updates.
export const INTERNAL_ROOTLESS_UPDATE_ORIGIN = Symbol('dkg-agent:internal-rootless-update-origin');

export const INTERNAL_QUEUED_UPDATE_OPERATION = Symbol('dkg-agent:internal-queued-update-operation');

// Pass local mint custody to the ACK handler without adding a wire option.
export const INTERNAL_MINT_ACK_HEAD = Symbol('dkg-agent:internal-mint-ack-head');
