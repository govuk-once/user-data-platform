// Types
export type {
  Entity,
  DynamoDBEntity,
  DynamoDBValue,
  DynamoDBAttributeMap,
  IdentityInput,
  SAREntity,
} from './types/Entity';

// Services
export { DynamoDbDataService } from './services/DynamoDbDataService';
export { DynamoDBIdentityService } from './services/DynamoDbIdentityService';
export { SarService } from './services/SarService';
export { EncryptionService } from './services/EncryptionService';
export { IdxClient } from './services/IdxClient';
export type {
  IdxClientOptions,
  IdxConsumerConfig,
  ExchangeIdentifierInput,
  LinkIdentifierInput,
  LinkIdentifierResult,
  UnlinkIdentifierInput,
} from './services/IdxClient';

export {
  buildDeterministicPairwiseUrn,
  decryptDeterministicPairwiseUrn,
  loadPairwiseUrnSecrets,
} from './services/pairwiseUrn';
export type {
  PairwiseUrnSecrets,
  PairwiseTokenPayload,
} from './services/pairwiseUrn';

export {
  createIdxIdentityResolver,
  createIdentityLookup,
} from './services/idxIdentity';
export type {
  IdxIdentityResolverOptions,
  ResolveIdentity,
} from './services/idxIdentity';

export {
  createIdxIdentityLinks,
  lazyIdxIdentityLinks,
} from './services/idxIdentityLinks';
export type {
  IdxIdentityClient,
  IdxIdentityLinks,
  IdxIdentityRecord,
} from './services/idxIdentityLinks';

// Factories
export * from './factory/ServiceFactory';
