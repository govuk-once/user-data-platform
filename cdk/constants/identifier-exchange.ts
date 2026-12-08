/** Our name in the identifier-exchange CONSUMERS configuration. */
export const IDENTIFIER_EXCHANGE_CONSUMER_NAME = 'udp';

/**
 * The lambdas that call the identifier-exchange API. Each one's execution role
 * is a separate principal there, granted only the endpoints listed here
 * (identifier-exchange operationIds).
 *
 * Keyed by principal name, which becomes part of an IAM role name in the
 * exchange account, so keep it short: lower-case letters, digits and hyphens
 * (identifier-exchange rejects anything else).
 */
export const identifierExchangePrincipals: Record<
  string,
  { routeName: string; endpoints: string[] }
> = {
  'create-user': {
    routeName: 'createUser',
    endpoints: ['linkIdentifier'],
  },
  exchange: {
    routeName: 'exchangeIdentity',
    endpoints: ['exchangeIdentifier'],
  },
  read: {
    routeName: 'readIdentity',
    endpoints: ['exchangeIdentifier'],
  },
  // createIdentity checks the app user exists before linking to it.
  link: {
    routeName: 'createIdentity',
    endpoints: ['linkIdentifier', 'exchangeIdentifier'],
  },
  // deleteIdentity finds the app user(s) a service id is linked from.
  unlink: {
    routeName: 'deleteIdentity',
    endpoints: ['unlinkIdentifier', 'exchangeIdentifier'],
  },
  'get-data': {
    routeName: 'getData',
    endpoints: ['exchangeIdentifier'],
  },
  'post-data': {
    routeName: 'postData',
    endpoints: ['exchangeIdentifier'],
  },
  'patch-data': {
    routeName: 'patchData',
    endpoints: ['exchangeIdentifier'],
  },
  'delete-data': {
    routeName: 'deleteData',
    endpoints: ['exchangeIdentifier'],
  },
};
