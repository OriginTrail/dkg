// SPDX-License-Identifier: Apache-2.0

pragma solidity ^0.8.20;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "solady/src/utils/ECDSA.sol";

/**
 * @title ConsentLib
 * @notice A party's consent to an EIP-712 digest, as `ServiceSubscriptions`
 *         takes it for a grant: by sending the transaction, or by a signature.
 *         Internal functions, so the contract that uses it carries the code and
 *         no library is linked.
 *
 * A signature verifies in one of two ways, tried in this order:
 *   - an ECDSA signature by the party's own key, 65 bytes `(r, s, v)` or 64
 *     bytes `(r, vs)` (EIP-2098), with a low `s`. An EOA signs so, and so does
 *     an EOA that delegates to code under EIP-7702: its key still signs for it,
 *     whatever the code it delegates to answers, or does not answer;
 *   - for an address with code, its ERC-1271 answer, asked in a staticcall: a
 *     revert, or any answer other than the magic value, is a bad signature.
 * The first is tried for every address. No key is known for the address of a
 * contract, so only the key of an EOA, delegated or not, passes it, and a
 * contract wallet consents through ERC-1271 as before.
 */
library ConsentLib {
    /// @dev `bytes4(keccak256("isValidSignature(bytes32,bytes)"))`.
    bytes4 internal constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    /// @dev floor(secp256k1n / 2). An ECDSA signature with a larger `s` is the
    ///      malleated twin of a low-`s` one and is refused; solady's recovery
    ///      does not check this itself.
    uint256 internal constant SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    /// @notice A party's consent, or why it is not given.
    enum Consent {
        // The party sends the transaction with no signature, or its signature
        // verifies.
        Given,
        // No signature, from a party that does not send the transaction.
        Missing,
        // A signature that does not verify, or any signature from the party
        // that sends the transaction, which consents by sending.
        Invalid
    }

    /**
     * @dev The consent of `party` to `digest` in a transaction that `sender`
     *      sends, in exactly one of two ways: `party` is `sender` and
     *      `signature` is empty, or `signature` verifies
     *      (`isValidSignature`).
     */
    function consentOf(
        address party,
        address sender,
        bytes32 digest,
        bytes calldata signature
    ) internal view returns (Consent) {
        if (sender == party) return signature.length == 0 ? Consent.Given : Consent.Invalid;
        if (signature.length == 0) return Consent.Missing;
        return isValidSignature(party, digest, signature) ? Consent.Given : Consent.Invalid;
    }

    /// @dev Whether `signature` is `signer`'s over `digest`: its own key's
    ///      ECDSA signature, or else, for an address with code, ERC-1271.
    function isValidSignature(address signer, bytes32 digest, bytes calldata signature) internal view returns (bool) {
        if (isValidEOASignature(signer, digest, signature)) return true;
        return signer.code.length != 0 && isValidERC1271Signature(signer, digest, signature);
    }

    /// @dev An ECDSA signature, 65 bytes `(r, s, v)` or 64 bytes `(r, vs)`,
    ///      with a low `s`, that recovers to `signer`.
    function isValidEOASignature(address signer, bytes32 digest, bytes calldata signature) internal view returns (bool) {
        uint256 s;
        if (signature.length == 65) {
            s = uint256(bytes32(signature[32:64]));
        } else if (signature.length == 64) {
            s = uint256(bytes32(signature[32:64])) & ((uint256(1) << 255) - 1);
        } else {
            return false;
        }
        if (s > SECP256K1_HALF_N) return false;
        address recovered = ECDSA.tryRecoverCalldata(digest, signature);
        return recovered != address(0) && recovered == signer;
    }

    /// @dev `signer`'s ERC-1271 answer, asked in a staticcall: only the magic
    ///      value verifies.
    function isValidERC1271Signature(
        address signer,
        bytes32 digest,
        bytes calldata signature
    ) internal view returns (bool) {
        (bool success, bytes memory result) = signer.staticcall(
            abi.encodeCall(IERC1271.isValidSignature, (digest, signature))
        );
        return success && result.length >= 32 && abi.decode(result, (bytes32)) == bytes32(ERC1271_MAGIC_VALUE);
    }
}
