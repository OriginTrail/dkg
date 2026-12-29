const STORAGE_ACK_MAX_STAGING_BYTES = 1, isStoredNameWord = () => false;
// packages/core/src/sparql-safe.ts
export class UnsafeSparqlValueError extends Error {
    constructor(message){
        super(message);
        this.name = 'UnsafeSparqlValueError';
    }
}
const UNSAFE_IRI_CHARS = /[<>"{}|\\^`\x00-\x20]/;
const IRI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>"{}|\\^`\x00-\x20]+$/;
export function assertSafeIri(value) {
    if (!value || UNSAFE_IRI_CHARS.test(value)) {
        throw new UnsafeSparqlValueError(`Unsafe or empty IRI value: ${value}`);
    }
    return value;
}
export function isSafeIri(value) {
    if (!value) return false;
    return IRI_SCHEME_RE.test(value);
}
export function sparqlIri(value) {
    assertSafeIri(value);
    return `<${value}>`;
}
export function escapeSparqlLiteral(value) {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
}
export function sparqlString(value) {
    return `"${escapeSparqlLiteral(value)}"`;
}
const SAFE_IRI_CHARS = '[^<>"{}|\\\\^`\\x00-\\x20>]';
const SAFE_RDF_LITERAL = new RegExp(`^"(?:[^"\\\\\\r\\n]|\\\\[tbnrf"'\\\\]|\\\\u[0-9a-fA-F]{4}|\\\\U[0-9a-fA-F]{8})*"` + `(?:@[A-Za-z]+(?:-[A-Za-z0-9]+)*|\\^\\^<${SAFE_IRI_CHARS}+>)?$`);
const SAFE_RDF_IRI_TERM = /^<[^<>"{}|\\^`\x00-\x20]+>$/;
export function assertSafeRdfTerm(value) {
    if (SAFE_RDF_LITERAL.test(value)) return;
    if (SAFE_RDF_IRI_TERM.test(value)) return;
    throw new UnsafeSparqlValueError(`Unsafe RDF term for CAS condition: ${value.slice(0, 80)}`);
}
export function sparqlInt(value, opts) {
    if (typeof value === 'bigint') {
        if (opts?.min !== undefined && value < BigInt(opts.min)) {
            throw new Error(`SPARQL integer ${value} below minimum ${opts.min}`);
        }
        if (opts?.max !== undefined && value > BigInt(opts.max)) {
            throw new Error(`SPARQL integer ${value} above maximum ${opts.max}`);
        }
        return value.toString();
    }
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
        throw new Error(`Invalid SPARQL integer: ${value}`);
    }
    if (opts?.min !== undefined && value < opts.min) {
        throw new Error(`SPARQL integer ${value} below minimum ${opts.min}`);
    }
    if (opts?.max !== undefined && value > opts.max) {
        throw new Error(`SPARQL integer ${value} above maximum ${opts.max}`);
    }
    return String(value);
}

// packages/core/src/memory-model.ts
export var MemoryLayer = /*#__PURE__*/ function(MemoryLayer) {
    MemoryLayer["WorkingMemory"] = "WM";
    MemoryLayer["SharedWorkingMemory"] = "SWM";
    MemoryLayer["VerifiableMemory"] = "VM";
    return MemoryLayer;
}({});
export function memoryLayerSlug(layer) {
    switch(layer){
        case "WM":
            return '_working_memory';
        case "SWM":
            return '_shared_memory';
        case "VM":
            return '_verifiable_memory';
    }
}
export var TrustLevel = /*#__PURE__*/ function(TrustLevel) {
    TrustLevel[TrustLevel["SelfAttested"] = 0] = "SelfAttested";
    TrustLevel[TrustLevel["Endorsed"] = 1] = "Endorsed";
    TrustLevel[TrustLevel["PartiallyVerified"] = 2] = "PartiallyVerified";
    TrustLevel[TrustLevel["ConsensusVerified"] = 3] = "ConsensusVerified";
    return TrustLevel;
}({});
export var TransitionType = /*#__PURE__*/ function(TransitionType) {
    TransitionType["CREATE"] = "CREATE";
    TransitionType["UPDATE"] = "UPDATE";
    return TransitionType;
}({});
export const ASSERTION_STATES = [
    'created',
    'promoted',
    'published',
    'finalized',
    'discarded'
];
export const VALID_ASSERTION_TRANSITIONS = new Map([
    [
        'created',
        [
            'promoted',
            'discarded'
        ]
    ],
    [
        'promoted',
        [
            'published',
            'discarded'
        ]
    ],
    [
        'published',
        [
            'finalized'
        ]
    ]
]);
export const ASSERTION_STATE_TO_LAYER = new Map([
    [
        'created',
        "WM"
    ],
    [
        'promoted',
        "SWM"
    ],
    [
        'published',
        "VM"
    ],
    [
        'finalized',
        "VM"
    ],
    [
        'discarded',
        null
    ]
]);
export const REMOVED_VIEWS = [
    'long-term-memory',
    'authoritative'
];
export const VALID_TRANSITIONS = new Map([
    [
        "WM",
        [
            "SWM"
        ]
    ],
    [
        "SWM",
        [
            "VM"
        ]
    ]
]);
export function isValidTransition(from, to) {
    return VALID_TRANSITIONS.get(from)?.includes(to) ?? false;
}
export const PUBLICATION_STATES = [
    'accepted',
    'claimed',
    'validated',
    'broadcast',
    'included',
    'finalized',
    'failed'
];
export const GET_VIEWS = [
    'working-memory',
    'shared-working-memory',
    'verifiable-memory'
];

// packages/core/src/constants.ts




export const PROTOCOL_PUBLISH = '/dkg/10.0.0/publish';
export const PROTOCOL_QUERY = '/dkg/10.0.0/query';
export const PROTOCOL_DISCOVER = '/dkg/10.0.0/discover';
export const PROTOCOL_SYNC = '/dkg/10.0.2/sync';
export const PROTOCOL_SYNC_POOLED = '/dkg/10.0.3/sync';
export const advertisesSyncProtocol = (protocols)=>protocols.includes(PROTOCOL_SYNC) || protocols.includes(PROTOCOL_SYNC_POOLED);
export const PROTOCOL_SYNC_CHANGELOG = '/dkg/10.0.2/sync-changelog';
export const PROTOCOL_GET_ASSERTION_ARTIFACT = '/dkg/10.0.2/get-assertion-artifact';
export const PROTOCOL_MESSAGE = '/dkg/10.0.1/message';
export const PROTOCOL_ACCESS = '/dkg/10.0.1/private-access';
export const PROTOCOL_QUERY_REMOTE = '/dkg/10.0.1/query-remote';
export const PROTOCOL_MARKETPLACE_QUOTE = '/dkg/10.0.1/marketplace-quote';
export const PROTOCOL_MARKETPLACE_SERVE = '/dkg/10.0.1/marketplace-serve';
export const PROTOCOL_MARKETPLACE_SERVE_LARGE = '/dkg/10.0.1/marketplace-serve-large';
export const PROTOCOL_SWM_SENDER_KEY = '/dkg/10.0.1/swm-sender-key';
export const PROTOCOL_SWM_UPDATE = '/dkg/10.0.1/swm-update';
export const PROTOCOL_SWM_UPDATE_RELAYED = '/dkg/10.0.1/swm-update-relayed';
export const PROTOCOL_SWM_SHARE_ACK = '/dkg/10.0.1/swm-share-ack';
export const PROTOCOL_SWM_CHANGE_NOTICE = '/dkg/10.0.1/swm-change-notice';
export const PROTOCOL_SWM_HOST_CATCHUP = '/dkg/10.0.1/swm-host-catchup';
export const PROTOCOL_JOIN_REQUEST = '/dkg/10.0.2/join-request';
export const PROTOCOL_VERIFY_PROPOSAL = '/dkg/10.0.1/verify-proposal';
export const PROTOCOL_VERIFY_APPROVAL = '/dkg/10.0.0/verify-approval';
export const PROTOCOL_STORAGE_ACK = '/dkg/10.0.1/storage-ack';
export const PROTOCOL_STORAGE_ACK_V2 = '/dkg/10.0.2/storage-ack';
export const PROTOCOL_STORAGE_UPDATE_ACK = '/dkg/10.0.1/storage-update-ack';
export const PROTOCOL_STORAGE_UPDATE_ACK_V2 = '/dkg/10.0.2/storage-update-ack';
export const PROTOCOL_GET_CIPHERTEXT_CHUNK = '/dkg/10.0.2/get-ciphertext-chunk';
export const PROTOCOL_NETWORK_IDENTITY = '/dkg/10.0.1/network-identity';
export const DHT_PROTOCOL = '/dkg/kad/1.0.0';
const NETWORK_TOPIC_PREFIX = 'dkg/network';
const NON_DKG_TOPIC_PREFIX = 'topic';
export function networkNamespaceSegment(networkId, chainId) {
    const parts = [
        networkId,
        chainId
    ].map((part)=>part?.trim()).filter((part)=>Boolean(part));
    for (const part of parts){
        if (!/^[A-Za-z0-9._:-]+$/.test(part)) {
            throw new Error(`Invalid DKG network namespace: ${part}`);
        }
    }
    return parts.join('.');
}
export function dhtProtocolForNetwork(networkId, chainId) {
    if (!networkId) return DHT_PROTOCOL;
    return `/dkg/${networkNamespaceSegment(networkId, chainId)}/kad/1.0.0`;
}
export function wireTopicForNetwork(networkId, logicalTopic, chainId) {
    if (!networkId) return logicalTopic;
    const segment = networkNamespaceSegment(networkId, chainId);
    const suffix = logicalTopic.startsWith('dkg/') ? logicalTopic.slice('dkg/'.length) : `${NON_DKG_TOPIC_PREFIX}/${logicalTopic}`;
    return `${NETWORK_TOPIC_PREFIX}/${segment}/${suffix}`;
}
export function logicalTopicFromWireTopic(networkId, wireTopic, chainId) {
    if (!networkId) return wireTopic;
    const prefix = `${NETWORK_TOPIC_PREFIX}/${networkNamespaceSegment(networkId, chainId)}/`;
    if (!wireTopic.startsWith(prefix)) return null;
    const suffix = wireTopic.slice(prefix.length);
    if (suffix.startsWith(`${NON_DKG_TOPIC_PREFIX}/`)) {
        return suffix.slice(NON_DKG_TOPIC_PREFIX.length + 1);
    }
    return `dkg/${suffix}`;
}
export const DKG_GOSSIP_MAX_MESSAGE_BYTES = STORAGE_ACK_MAX_STAGING_BYTES;
export const DKG_GOSSIP_MAX_RPC_BYTES = DKG_GOSSIP_MAX_MESSAGE_BYTES + 256 * 1024;
export const DKG_GOSSIP_MAX_TOPIC_BYTES_PER_PEER = 8 * 1024 * 1024;
export const DKG_GOSSIP_MAX_TOPIC_BYTES_PER_PEER_MAINNET = 2 * 1024 * 1024;
export function gossipMaxTopicBytesPerPeer(networkConfigName) {
    return networkConfigName?.startsWith('mainnet-') ? DKG_GOSSIP_MAX_TOPIC_BYTES_PER_PEER_MAINNET : DKG_GOSSIP_MAX_TOPIC_BYTES_PER_PEER;
}
export function contextGraphSharedMemoryTopic(contextGraphId) {
    return `dkg/context-graph/${contextGraphId}/shared-memory`;
}
export const contextGraphWorkspaceTopic = contextGraphSharedMemoryTopic;
export function contextGraphFinalizationTopic(contextGraphId) {
    return `dkg/context-graph/${contextGraphId}/finalization`;
}
export function contextGraphUpdateTopic(contextGraphId) {
    return `dkg/context-graph/${contextGraphId}/update`;
}
export function contextGraphAppTopic(contextGraphId) {
    return `dkg/context-graph/${contextGraphId}/app`;
}
export function contextGraphSessionsTopic(contextGraphId) {
    return `dkg/context-graph/${contextGraphId}/sessions`;
}
export function contextGraphSessionTopic(contextGraphId, sessionId) {
    return `dkg/context-graph/${contextGraphId}/sessions/${sessionId}`;
}
export function networkPeersTopic() {
    return 'dkg/network/peers';
}
export function contextGraphDataUri(contextGraphId, subGraphId) {
    if (subGraphId !== undefined) {
        return `did:dkg:context-graph:${contextGraphId}/context/${subGraphId}`;
    }
    return `did:dkg:context-graph:${contextGraphId}`;
}
export function contextGraphMetaUri(contextGraphId, subGraphId) {
    if (subGraphId !== undefined) {
        return `did:dkg:context-graph:${contextGraphId}/context/${subGraphId}/_meta`;
    }
    return `did:dkg:context-graph:${contextGraphId}/_meta`;
}
export function parseContextGraphContextStorageUri(uri) {
    const prefix = 'did:dkg:context-graph:';
    if (!uri.startsWith(prefix)) return undefined;
    const context = /^(.*)\/context\/([^/]+)(\/_meta)?$/.exec(uri.slice(prefix.length));
    if (!context || context[1].length === 0) return undefined;
    return {
        contextGraphId: context[1],
        subGraphId: context[2],
        metadata: context[3] !== undefined
    };
}
export function contextGraphPrivateUri(contextGraphId) {
    return `did:dkg:context-graph:${contextGraphId}/_private`;
}
export function contextGraphSharedMemoryUri(contextGraphId, subGraphName) {
    return contextGraphLayerBaseUri(contextGraphId, MemoryLayer.SharedWorkingMemory, subGraphName);
}
export function sharedMemoryReadBothFilter(swmGraph, graphVar = "?g") {
    const safeSwmGraph = assertSafeIri(swmGraph);
    if (!/^\?[A-Za-z_][A-Za-z0-9_]*$/.test(graphVar)) {
        throw new Error(`Unsafe SPARQL graph variable: ${graphVar}`);
    }
    return `FILTER(((STRSTARTS(STR(${graphVar}), "${safeSwmGraph}/") && !STRSTARTS(STR(${graphVar}), "${safeSwmGraph}/staging/")) || STR(${graphVar}) = "${safeSwmGraph}"))`;
}
export function contextGraphSharedMemoryMetaUri(contextGraphId, subGraphName) {
    if (subGraphName) return `did:dkg:context-graph:${contextGraphId}/${subGraphName}/_shared_memory_meta`;
    return `did:dkg:context-graph:${contextGraphId}/_shared_memory_meta`;
}
export function contextGraphVerifiableMemoryRootUri(contextGraphId, subGraphName) {
    return contextGraphLayerBaseUri(contextGraphId, MemoryLayer.VerifiableMemory, subGraphName);
}
export function contextGraphVerifiableMemoryUri(contextGraphId, verifiableMemoryId, subGraphName) {
    return `${contextGraphVerifiableMemoryRootUri(contextGraphId, subGraphName)}/${verifiableMemoryId}`;
}
export function contextGraphVerifiableMemoryMetaUri(contextGraphId, verifiableMemoryId) {
    return `${contextGraphVerifiableMemoryUri(contextGraphId, verifiableMemoryId)}/_meta`;
}
export function contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName) {
    if (subGraphName) return `did:dkg:context-graph:${contextGraphId}/${subGraphName}/assertion/${agentAddress}/${name}`;
    return `did:dkg:context-graph:${contextGraphId}/assertion/${agentAddress}/${name}`;
}
export function parseContextGraphAssertionStorageUri(subject) {
    const PREFIX = 'did:dkg:context-graph:';
    if (!subject.startsWith(PREFIX)) return undefined;
    const parts = subject.slice(PREFIX.length).split('/');
    if (parts.length < 4) return undefined;
    const name = parts[parts.length - 1];
    const agentAddress = parts[parts.length - 2];
    if (parts[parts.length - 3] !== 'assertion' || name.length === 0 || agentAddress.length === 0) return undefined;
    const scope = parts.slice(0, parts.length - 3).join('/');
    return scope.length === 0 ? undefined : {
        scope,
        agentAddress,
        name
    };
}
export function parseContextGraphAssertionUri(subject) {
    const coordinate = parseContextGraphAssertionStorageUri(subject);
    return coordinate && /^0x[0-9a-fA-F]{40}$/.test(coordinate.agentAddress) ? coordinate : undefined;
}
export function contextGraphAssertionQueryBounds(contextGraphId, name, subGraphName) {
    const scope = subGraphName ? `${contextGraphId}/${subGraphName}` : contextGraphId;
    return {
        scope,
        prefix: `did:dkg:context-graph:${scope}/assertion/`,
        suffix: `/${name}`
    };
}
export function canonicalKnowledgeAssetAgentAddress(agentAddress) {
    return /^0x[0-9a-fA-F]{40}$/.test(agentAddress) ? agentAddress.toLowerCase() : agentAddress;
}
export function knowledgeAssetAgentAddressesEqual(left, right) {
    return canonicalKnowledgeAssetAgentAddress(left) === canonicalKnowledgeAssetAgentAddress(right);
}
export function canonicalKnowledgeAssetGraphIdentitySuffix(agentAddress, kaNumber) {
    const canonicalAgentAddress = canonicalKnowledgeAssetAgentAddress(agentAddress);
    return `${canonicalAgentAddress}/${kaNumber}`;
}
function contextGraphLayerBaseUri(contextGraphId, layer, subGraphName) {
    const base = subGraphName ? `did:dkg:context-graph:${contextGraphId}/${subGraphName}` : `did:dkg:context-graph:${contextGraphId}`;
    return `${base}/${memoryLayerSlug(layer)}`;
}
export function contextGraphLayerUri(contextGraphId, layer, agentAddress, kaNumber, subGraphName) {
    const layerBase = contextGraphLayerBaseUri(contextGraphId, layer, subGraphName);
    return `${layerBase}/${canonicalKnowledgeAssetGraphIdentitySuffix(agentAddress, kaNumber)}`;
}
export function contextGraphLayerUriCandidates(contextGraphId, layer, agentAddress, kaNumber, subGraphName) {
    const layerBase = contextGraphLayerBaseUri(contextGraphId, layer, subGraphName);
    const canonical = `${layerBase}/${canonicalKnowledgeAssetGraphIdentitySuffix(agentAddress, kaNumber)}`;
    const legacy = `${layerBase}/${agentAddress}/${kaNumber}`;
    return canonical === legacy ? [
        canonical
    ] : [
        canonical,
        legacy
    ];
}
export function contextGraphAssertionPrefixCandidates(contextGraphId, agentAddress, subGraphName) {
    const base = subGraphName ? `did:dkg:context-graph:${contextGraphId}/${subGraphName}` : `did:dkg:context-graph:${contextGraphId}`;
    const canonical = `${base}/assertion/${canonicalKnowledgeAssetAgentAddress(agentAddress)}/`;
    const legacy = `${base}/assertion/${agentAddress}/`;
    return canonical === legacy ? [
        canonical
    ] : [
        canonical,
        legacy
    ];
}
export function contextGraphLayerPrefixCandidates(contextGraphId, layer, agentAddress, subGraphName) {
    const layerBase = contextGraphLayerBaseUri(contextGraphId, layer, subGraphName);
    const canonical = `${layerBase}/${canonicalKnowledgeAssetAgentAddress(agentAddress)}/`;
    const legacy = `${layerBase}/${agentAddress}/`;
    return canonical === legacy ? [
        canonical
    ] : [
        canonical,
        legacy
    ];
}
const MEMORY_LAYER_BY_SLUG = new Map([
    [
        memoryLayerSlug(MemoryLayer.WorkingMemory),
        MemoryLayer.WorkingMemory
    ],
    [
        memoryLayerSlug(MemoryLayer.SharedWorkingMemory),
        MemoryLayer.SharedWorkingMemory
    ],
    [
        memoryLayerSlug(MemoryLayer.VerifiableMemory),
        MemoryLayer.VerifiableMemory
    ]
]);
export function parseContextGraphLayerUri(graphUri) {
    const prefix = 'did:dkg:context-graph:';
    if (!graphUri.startsWith(prefix)) return undefined;
    const segments = graphUri.slice(prefix.length).split('/');
    if (segments.length !== 4 && segments.length !== 5) return undefined;
    const layerIndex = segments.length - 3;
    const layer = MEMORY_LAYER_BY_SLUG.get(segments[layerIndex]);
    if (!layer) return undefined;
    const contextGraphId = segments[0];
    const subGraphName = layerIndex === 2 ? segments[1] : undefined;
    const agentAddress = segments[layerIndex + 1];
    const kaNumberRaw = segments[layerIndex + 2];
    if (!contextGraphId || !/^0x[0-9a-fA-F]{40}$/.test(agentAddress) || !/^\d+$/.test(kaNumberRaw)) return undefined;
    return {
        contextGraphId,
        subGraphName,
        layer,
        agentAddress,
        kaNumber: BigInt(kaNumberRaw)
    };
}
export function contextGraphRulesUri(contextGraphId) {
    return `did:dkg:context-graph:${contextGraphId}/_rules`;
}
export function assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName) {
    if (subGraphName) return `urn:dkg:assertion:${contextGraphId}:${subGraphName}:${agentAddress}:${name}`;
    return `urn:dkg:assertion:${contextGraphId}:${agentAddress}:${name}`;
}
export function contextGraphSubGraphUri(contextGraphId, subGraphName) {
    return `did:dkg:context-graph:${contextGraphId}/${subGraphName}`;
}
export function contextGraphSubGraphMetaUri(contextGraphId, subGraphName) {
    return `did:dkg:context-graph:${contextGraphId}/${subGraphName}/_meta`;
}
export function contextGraphSubGraphPrivateUri(contextGraphId, subGraphName) {
    return `did:dkg:context-graph:${contextGraphId}/${subGraphName}/_private`;
}
export function contextGraphCatalogUri(contextGraphId) {
    return `did:dkg:context-graph:${contextGraphId}/_catalog`;
}
export function validateContextGraphId(id) {
    if (typeof id !== 'string') return {
        valid: false,
        reason: 'Context graph ID must be a string'
    };
    if (id.length === 0) return {
        valid: false,
        reason: 'Context graph ID cannot be empty'
    };
    if (id.length > 256) return {
        valid: false,
        reason: 'Context graph ID exceeds 256 characters'
    };
    if (!/^[\w:/.@\-]+$/.test(id)) return {
        valid: false,
        reason: 'Context graph ID contains disallowed characters (allowed: alphanumeric, _, :, /, ., @, -)'
    };
    if (id.split('/').some((segment)=>segment === '.' || segment === '..')) {
        return {
            valid: false,
            reason: 'Context graph ID cannot contain "." or ".." path segments'
        };
    }
    return {
        valid: true
    };
}
export function validateNewContextGraphId(id) {
    const validation = validateContextGraphId(id);
    if (!validation.valid) return validation;
    const reservedSegment = id.split('/').find((segment)=>segment.startsWith('_'));
    if (reservedSegment) {
        return {
            valid: false,
            reason: `Context graph ID contains reserved storage partition segment "${reservedSegment}"`
        };
    }
    return {
        valid: true
    };
}
export function deriveCuratorDidFromCgId(contextGraphId) {
    const match = /^(0x[0-9a-fA-F]{40})\/.+$/.exec(contextGraphId);
    if (!match) return null;
    return `did:dkg:agent:${match[1]}`;
}
export function validateSubGraphName(name) {
    if (!name || name.length === 0) return {
        valid: false,
        reason: 'Sub-graph name cannot be empty'
    };
    if (name.startsWith('_')) return {
        valid: false,
        reason: 'Sub-graph names starting with "_" are reserved for protocol graphs'
    };
    if (name.includes('/')) return {
        valid: false,
        reason: 'Sub-graph names cannot contain "/"'
    };
    if (/[<>"{}|^`\\\s]/.test(name)) return {
        valid: false,
        reason: 'Sub-graph name contains characters unsafe for IRIs'
    };
    if (isStoredNameWord(name)) return {
        valid: false,
        reason: `"${name}" is a reserved path segment`
    };
    return {
        valid: true
    };
}
export function validateAssertionName(name) {
    if (!name || name.length === 0) return {
        valid: false,
        reason: 'Assertion name cannot be empty'
    };
    if (name.includes('/')) return {
        valid: false,
        reason: 'Assertion name cannot contain "/"'
    };
    if (/[<>"{}|^`\\\s]/.test(name)) return {
        valid: false,
        reason: 'Assertion name contains characters unsafe for IRIs'
    };
    if (name.length > 256) return {
        valid: false,
        reason: 'Assertion name exceeds 256 characters'
    };
    return {
        valid: true
    };
}
export function contextGraphPublishTopic(contextGraphId) {
    return contextGraphFinalizationTopic(contextGraphId);
}
export function contextGraphDataGraphUri(contextGraphId) {
    return contextGraphDataUri(contextGraphId);
}
export function contextGraphMetaGraphUri(contextGraphId) {
    return contextGraphMetaUri(contextGraphId);
}
export function contextGraphPrivateGraphUri(contextGraphId) {
    return contextGraphPrivateUri(contextGraphId);
}
export function contextGraphWorkspaceGraphUri(contextGraphId) {
    return contextGraphSharedMemoryUri(contextGraphId);
}
export function contextGraphWorkspaceMetaGraphUri(contextGraphId) {
    return contextGraphSharedMemoryMetaUri(contextGraphId);
}

// packages/epcis/src/epcis-vocabulary.ts

export const EPCIS_DECLARED_EVENT_TYPE = 'http://dkg.io/ontology/epcisEventType';
export const EPCIS_TYPE_PREFIX = 'https://gs1.github.io/EPCIS/';
export const EPCIS_CURRENT_PREFIX = 'https://ref.gs1.org/epcis/';
export const EPCIS_NAMESPACES = [
    EPCIS_TYPE_PREFIX,
    EPCIS_CURRENT_PREFIX
];
export const EPCIS_STANDARD_EVENT_TYPES = Object.freeze([
    'ObjectEvent',
    'AggregationEvent',
    'TransactionEvent',
    'TransformationEvent',
    'AssociationEvent'
]);
export function epcisPropertyIris(...properties) {
    return properties.flatMap((property)=>EPCIS_NAMESPACES.map((prefix)=>`${prefix}${property}`));
}
export function standardEpcisEventIris(name) {
    return EPCIS_NAMESPACES.flatMap((prefix)=>(name ? [
            name
        ] : EPCIS_STANDARD_EVENT_TYPES).map((type)=>`${prefix}${type}`));
}
export function resolveEpcisEventType(value) {
    const name = EPCIS_STANDARD_EVENT_TYPES.find((name)=>value === name || EPCIS_NAMESPACES.some((prefix)=>value === `${prefix}${name}`));
    if (name) return {
        kind: 'standard',
        name,
        iri: `${EPCIS_TYPE_PREFIX}${name}`
    };
    if (isSafeIri(value)) return {
        kind: EPCIS_NAMESPACES.some((prefix)=>value.startsWith(prefix)) ? 'gs1-extension' : 'external',
        iri: value
    };
    return undefined;
}
export function resolveEpcisQueryEventType(value) {
    return resolveEpcisEventType(value) ?? (/^[A-Za-z][A-Za-z0-9._-]*$/.test(value) ? {
        kind: 'gs1-extension',
        iri: `${EPCIS_TYPE_PREFIX}${value}`
    } : undefined);
}
export function standardEpcisEventType(value) {
    const resolved = resolveEpcisEventType(value);
    return resolved?.kind === 'standard' ? resolved.name : undefined;
}
export function compactEpcisEventType(value) {
    const resolved = resolveEpcisEventType(value);
    return resolved?.kind === 'standard' ? resolved.name : value;
}

// packages/epcis/src/epcis-event-discovery.ts


export function buildEpcisEventDiscoveryPattern({ metaGraph, publicGraph, partition }) {
    const standardTypes = standardEpcisEventIris().map(sparqlIri).join(', ');
    const properties = (field)=>epcisPropertyIris(field).map(sparqlIri).join(' ');
    const rootEvidence = [
        `EXISTS { VALUES ?_eventListPred { ${properties('eventList')} }
      ?_eventList ?_eventListPred ?event . }`,
        `EXISTS { GRAPH ${sparqlIri(metaGraph)} { ?_rootPublication dkg:rootEntity ?event . } }`
    ];
    const hasEventTime = 'BOUND(?_eventTime_term)';
    if (partition === 'swm') {
        rootEvidence.push(`(${hasEventTime}
      && EXISTS { GRAPH ${sparqlIri(publicGraph)} { ?event <http://dkg.io/ontology/privateDataAnchor> "true" . } })`);
    }
    const standardType = `?eventType IN (${standardTypes})`;
    const gs1Type = EPCIS_NAMESPACES.map((prefix)=>`STRSTARTS(STR(?eventType), "${prefix}")`).join(' || ');
    const hasTimeZone = `EXISTS { VALUES ?_epcis_eventTimeZoneOffset_evidence { ${properties('eventTimeZoneOffset')} }
      ?event ?_epcis_eventTimeZoneOffset_evidence ?_typeEvidence_eventTimeZoneOffset . }`;
    const noStandardType = `NOT EXISTS { ?event a ?_standardEventType .
      FILTER(?_standardEventType IN (${standardTypes})) }`;
    return `FILTER(IF(BOUND(?_declaredEventType), true,
    IF(${standardType} || ((${gs1Type}) && ${hasEventTime}),
      IF(IF(${standardType}, true, ${hasTimeZone} && ${noStandardType}), ${rootEvidence.join(' || ')}, false), false)))`;
}
export function buildEpcisEventTypeBinding() {
    const expression = EPCIS_STANDARD_EVENT_TYPES.reduceRight((fallback, name)=>{
        const aliases = standardEpcisEventIris(name).map(sparqlIri).join(', ');
        return `IF(?_rawEventType IN (${aliases}), ${sparqlIri(`${EPCIS_TYPE_PREFIX}${name}`)}, ${fallback})`;
    }, '?_rawEventType');
    return `BIND(${expression} AS ?eventType)`;
}

// packages/epcis/src/query-builder.ts



export class EpcisQueryInputError extends Error {
    constructor(message){
        super(message);
        this.name = 'EpcisQueryInputError';
    }
}
const PREFIXES = `
PREFIX epcis: <${EPCIS_TYPE_PREFIX}>
PREFIX epcisCurrent: <${EPCIS_CURRENT_PREFIX}>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
PREFIX dkg: <http://dkg.io/ontology/>
`;
export function escapeSparql(value) {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
export function normalizeGs1Vocabulary(prefix, value) {
    if (!value || typeof value !== 'string') {
        throw new Error(`Invalid ${prefix} value`);
    }
    if (!value.includes('://')) {
        return `https://ref.gs1.org/cbv/${prefix}-${value}`;
    }
    return value;
}
export function normalizeBizStep(value) {
    if (!value || typeof value !== 'string') {
        throw new Error('Invalid bizStep value');
    }
    return normalizeGs1Vocabulary('BizStep', value);
}
function extensionFieldPattern(field) {
    return `{ ?event ?${field}Predicate ?${field} .
      FILTER(REPLACE(STR(?${field}Predicate), "^.*[/#]", "") = "${field}") }`;
}
function propertyAlternatives(...properties) {
    return epcisPropertyIris(...properties).map(sparqlIri).join(' ');
}
const JOIN_AS_SET = 'MINUS { ?event <urn:dkg:epcis:no-such-property> ?_noValue }';
const MAX_EVENTS_LOOKED_UP = 100;
function joinedAsSet(block) {
    return `${block.slice(0, block.lastIndexOf('}'))}${JOIN_AS_SET} }`;
}
function epcisPropertyPattern(property, object, bindingSuffix = 'value') {
    const predicate = `?_epcis_${property}_${bindingSuffix}`;
    return `{ VALUES ${predicate} { ${propertyAlternatives(property)} }
      ?event ${predicate} ${object} . }`;
}
function epcisResponseFieldPattern(property) {
    const predicate = `?_epcis_${property}_value`;
    const term = `?_${property}_term`;
    return `{ VALUES ${predicate} { ${propertyAlternatives(property)} }
      ?event ${predicate} ${term} .
      BIND(STR(${term}) AS ?${property}) }`;
}
export function buildEpcisQuery(params, contextGraphId, events) {
    return buildEventQuery(params, contextGraphId, {
        select: 'rows',
        events
    });
}
export function buildEpcisPageQuery(params, contextGraphId) {
    return buildEventQuery(params, contextGraphId, {
        select: 'page'
    });
}
export const MAX_EVENTS_PER_PAGE = 1000;
export function epcisPageBounds(params) {
    const limit = Math.min(Math.max(params.limit ?? 100, 1), MAX_EVENTS_PER_PAGE + 1);
    const offset = Math.max(params.offset ?? 0, 0);
    if (!Number.isSafeInteger(offset) || offset > 10_000) {
        throw new EpcisQueryInputError('offset must be a safe integer no greater than 10000');
    }
    return {
        limit,
        offset
    };
}
function buildEventQuery(params, contextGraphId, read) {
    const eventType = params.eventType ? resolveEpcisQueryEventType(params.eventType) : undefined;
    const eventTypeIri = eventType?.iri;
    if (params.eventType && !eventTypeIri) {
        throw new EpcisQueryInputError('eventType must be an EPCIS event name or an absolute event type IRI');
    }
    const externalEventType = eventType?.kind === 'external';
    const partition = params.finalized === false ? 'swm' : 'finalized';
    const publicGraph = partition === 'swm' ? contextGraphSharedMemoryUri(contextGraphId, params.subGraphName) : params.subGraphName ? contextGraphSubGraphUri(contextGraphId, params.subGraphName) : contextGraphDataUri(contextGraphId);
    const dataGraphStartsWith = (prefix)=>`STRSTARTS(STR(?dataGraph), "${escapeSparql(prefix)}")`;
    const isAssetGraph = partition === 'swm' ? `(${dataGraphStartsWith(`${publicGraph}/`)} && !${dataGraphStartsWith(`${publicGraph}/staging/`)})` : dataGraphStartsWith(contextGraphVerifiableMemoryUri(contextGraphId, '', params.subGraphName));
    const metaGraph = partition === 'swm' ? contextGraphSharedMemoryMetaUri(contextGraphId, params.subGraphName) : contextGraphMetaUri(contextGraphId);
    const privateGraph = params.subGraphName ? contextGraphSubGraphPrivateUri(contextGraphId, params.subGraphName) : contextGraphPrivateUri(contextGraphId);
    const namedEvents = read.select === 'rows' && read.events ? read.events.map(sparqlIri) : params.eventID ? [
        `<${escapeSparql(params.eventID)}>`
    ] : undefined;
    const readAsSets = !namedEvents || namedEvents.length > MAX_EVENTS_LOOKED_UP;
    const optional = (block, asSet = readAsSets)=>`OPTIONAL ${asSet ? joinedAsSet(block) : block}`;
    const requiredPatterns = [];
    const filterClauses = [];
    const requireField = (block, condition, asSet = readAsSets)=>{
        requiredPatterns.push(optional(block, asSet));
        filterClauses.push(`FILTER(${condition})`);
    };
    const optionalClauses = [];
    const orderClauses = [];
    requiredPatterns.push(optional(`{ ?event <${EPCIS_DECLARED_EVENT_TYPE}> ?_declaredEventType . }`));
    filterClauses.push('FILTER(!BOUND(?_declaredEventType) || ?_rawEventType = ?_declaredEventType)');
    requiredPatterns.push(buildEpcisEventTypeBinding());
    const timingFields = [
        {
            field: 'eventTime',
            required: externalEventType || Boolean(params.from || params.to)
        },
        {
            field: 'eventTimeZoneOffset',
            required: externalEventType
        }
    ];
    for (const { field, required } of timingFields){
        const binding = epcisResponseFieldPattern(field);
        if (required) requireField(binding, `BOUND(?${field})`);
        else (field === 'eventTime' ? orderClauses : optionalClauses).push(optional(binding));
    }
    if (params.eventID) {
        filterClauses.push(`FILTER(?event = <${escapeSparql(params.eventID)}>)`);
    }
    if (eventTypeIri) {
        filterClauses.push(`FILTER(?eventType = ${sparqlIri(eventTypeIri)})`);
    }
    if (params.epc) {
        const epcValue = escapeSparql(params.epc);
        requireField(`{ VALUES ?_epcPred { ${propertyAlternatives('epcList', 'childEPCs')} }
      ?event ?_epcPred ?_epcValue . FILTER(STR(?_epcValue) = "${epcValue}") }`, 'BOUND(?_epcValue)');
    }
    if (params.anyEPC) {
        const epcValue = escapeSparql(params.anyEPC);
        requireField(`{ VALUES ?_anyEpcPred { ${propertyAlternatives('epcList', 'childEPCs', 'parentID', 'inputEPCList', 'outputEPCList')} }
      ?event ?_anyEpcPred ?_anyEpcValue . FILTER(STR(?_anyEpcValue) = "${epcValue}") }`, 'BOUND(?_anyEpcValue)');
    }
    optionalClauses.push(optional(epcisPropertyPattern('epcList', '?epc')));
    if (params.parentID) {
        requireField(epcisResponseFieldPattern('parentID'), `STR(?parentID) = "${escapeSparql(params.parentID)}"`);
    } else {
        optionalClauses.push(optional(epcisResponseFieldPattern('parentID')));
    }
    if (params.childEPC) {
        requireField(epcisPropertyPattern('childEPCs', '?_childEPCMatch', 'filter'), `STR(?_childEPCMatch) = "${escapeSparql(params.childEPC)}"`);
    }
    if (params.inputEPC) {
        requireField(epcisPropertyPattern('inputEPCList', '?_inputEPCMatch', 'filter'), `STR(?_inputEPCMatch) = "${escapeSparql(params.inputEPC)}"`);
    }
    if (params.outputEPC) {
        requireField(epcisPropertyPattern('outputEPCList', '?_outputEPCMatch', 'filter'), `STR(?_outputEPCMatch) = "${escapeSparql(params.outputEPC)}"`);
    }
    if (params.bizStep) {
        const bizStepUri = normalizeBizStep(params.bizStep);
        requireField(epcisResponseFieldPattern('bizStep'), `STR(?bizStep) = "${escapeSparql(bizStepUri)}"`);
    } else {
        optionalClauses.push(optional(epcisResponseFieldPattern('bizStep')));
    }
    if (params.bizLocation) {
        requireField(epcisPropertyPattern('bizLocation', `<${escapeSparql(params.bizLocation)}>`, 'filter'), 'BOUND(?_epcis_bizLocation_filter)');
    }
    optionalClauses.push(optional(epcisResponseFieldPattern('bizLocation')));
    if (params.from && params.to) {
        filterClauses.push(`FILTER(xsd:dateTime(STR(?eventTime)) >= xsd:dateTime("${escapeSparql(params.from)}") && xsd:dateTime(STR(?eventTime)) < xsd:dateTime("${escapeSparql(params.to)}"))`);
    } else if (params.from) {
        filterClauses.push(`FILTER(xsd:dateTime(STR(?eventTime)) >= xsd:dateTime("${escapeSparql(params.from)}"))`);
    } else if (params.to) {
        filterClauses.push(`FILTER(xsd:dateTime(STR(?eventTime)) < xsd:dateTime("${escapeSparql(params.to)}"))`);
    }
    if (params.action) {
        requireField(epcisResponseFieldPattern('action'), `STR(?action) = "${escapeSparql(params.action)}"`);
    } else {
        optionalClauses.push(optional(epcisResponseFieldPattern('action')));
    }
    if (params.disposition) {
        const dispUri = normalizeGs1Vocabulary('Disp', params.disposition);
        requireField(epcisResponseFieldPattern('disposition'), `STR(?disposition) = "${escapeSparql(dispUri)}"`);
    } else {
        optionalClauses.push(optional(epcisResponseFieldPattern('disposition')));
    }
    if (params.readPoint) {
        requireField(epcisPropertyPattern('readPoint', `<${escapeSparql(params.readPoint)}>`, 'filter'), 'BOUND(?_epcis_readPoint_filter)');
    }
    optionalClauses.push(optional(epcisResponseFieldPattern('readPoint')));
    optionalClauses.push(optional(epcisPropertyPattern('childEPCs', '?childEPCs')));
    optionalClauses.push(optional(epcisPropertyPattern('inputEPCList', '?inputEPCList')));
    optionalClauses.push(optional(epcisPropertyPattern('outputEPCList', '?outputEPCList')));
    const extensionAsSet = !namedEvents;
    const configurationIdPattern = extensionFieldPattern('configurationId');
    if (params.configurationId) {
        requireField(configurationIdPattern, `STR(?configurationId) = "${escapeSparql(params.configurationId)}"`, extensionAsSet);
    } else {
        optionalClauses.push(optional(configurationIdPattern, extensionAsSet));
    }
    const shipmentIdPattern = extensionFieldPattern('shipmentId');
    if (params.shipmentId) {
        requireField(shipmentIdPattern, `STR(?shipmentId) = "${escapeSparql(params.shipmentId)}"`, extensionAsSet);
    } else {
        optionalClauses.push(optional(shipmentIdPattern, extensionAsSet));
    }
    const { limit, offset } = epcisPageBounds(params);
    const typePattern = '?event a ?_rawEventType .';
    const graphBody = [
        ...namedEvents ? [
            `VALUES ?event { ${namedEvents.join(' ')} }`
        ] : [],
        namedEvents && readAsSets ? joinedAsSet(`{ ${typePattern} }`) : typePattern,
        ...requiredPatterns,
        ...orderClauses,
        ...!eventTypeIri ? [
            buildEpcisEventDiscoveryPattern({
                metaGraph,
                publicGraph,
                partition
            })
        ] : [],
        ...read.select === 'rows' ? optionalClauses : []
    ].join('\n    ');
    const matches = `GRAPH ?dataGraph {
    ${graphBody}
  }
  FILTER(IF(?dataGraph = <${publicGraph}> || ${isAssetGraph}, true,
    ?dataGraph = <${privateGraph}> && EXISTS { GRAPH <${publicGraph}> { ?event dkg:privateDataAnchor "true" . } }))
  ${filterClauses.join('\n  ')}`;
    const order = 'DESC(COALESCE(xsd:dateTime(STR(?eventTime)), "0001-01-01T00:00:00Z"^^xsd:dateTime)) ?event';
    if (read.select === 'page') {
        return `${PREFIXES}
SELECT DISTINCT ?event ?eventTime
WHERE {
  ${matches}
}
ORDER BY ${order}
LIMIT ${offset + limit}`;
    }
    const rowFields = '?eventType ?eventTime ?eventTimeZoneOffset ?bizStep ?bizLocation ?disposition ?readPoint ?action ?parentID ?configurationId ?shipmentId ?ual';
    return `${PREFIXES}
SELECT ?event ${rowFields}
  (GROUP_CONCAT(DISTINCT STR(?epc); SEPARATOR=", ") AS ?epcList)
  (GROUP_CONCAT(DISTINCT STR(?childEPCs); SEPARATOR=", ") AS ?childEPCList)
  (GROUP_CONCAT(DISTINCT STR(?inputEPCList); SEPARATOR=", ") AS ?inputEPCs)
  (GROUP_CONCAT(DISTINCT STR(?outputEPCList); SEPARATOR=", ") AS ?outputEPCs)
WHERE {
  ${matches}
  OPTIONAL { GRAPH <${metaGraph}> { ?_asset dkg:assertionGraph ?dataGraph ; dkg:kaUal ?_assetUal . } }
  OPTIONAL {
    GRAPH <${metaGraph}> {
      { ?ka dkg:rootEntity ?event . ?ka dkg:partOf ?_eventUal . }
      union
      { ?_eventUal dkg:rootEntity ?event . ?_eventUal dkg:batchId ?ualBid . }
    }
  }
  BIND(COALESCE(?_assetUal, ?_eventUal) AS ?ual)
}
GROUP BY ?event ${rowFields}
ORDER BY ${order} ${rowFields}
LIMIT ${limit}
OFFSET ${offset}`;
}
