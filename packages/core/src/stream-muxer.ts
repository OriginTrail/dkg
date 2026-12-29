// SPDX-License-Identifier: Apache-2.0

import type { StreamMuxerFactory } from '@libp2p/interface';
import { yamux } from '@libp2p/yamux';

/**
 * How many streams a peer may open on a connection before this node has
 * finished setting up its own side. One more closes the connection, with
 * every request on it.
 *
 * The side that dialled is done first. Requests that waited for the
 * connection, or are sent again because the last one was lost, then open
 * their streams in the same instant. libp2p's default of 10 is too few for
 * that: a marketplace buyer alone can have 32 calls under way to one seller
 * (`turnLimitsOf` in the marketplace package), and identify, gossip and the
 * other protocols open theirs beside them.
 */
export const MAX_EARLY_STREAMS = 64;

/** What multiplexes the streams of a node's connections. */
export const streamMuxer = (): (() => StreamMuxerFactory) => yamux({ maxEarlyStreams: MAX_EARLY_STREAMS });
