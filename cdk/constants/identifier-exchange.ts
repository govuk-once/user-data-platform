/** Our name in the identifier-exchange CONSUMERS configuration. */
export const IDENTIFIER_EXCHANGE_CONSUMER_NAME = 'udp';

/**
 * The lambdas that call the identifier-exchange API. Each one's execution role
 * is a separate principal there, granted only the endpoints listed here
 * (identifier-exchange operationIds).
 *
 * Keyed by principal name, which becomes part of an IAM role name in the
 * exchange account, so keep it short: lower-case letters, digits and hyphens.
 */
export const identifierExchangePrincipals: Record<
  string,
  { routeName: string; outputId: string; endpoints: string[] }
> = {
  exchange: {
    routeName: 'exchangeIdentity',
    outputId: 'IdentifierExchangeExchangeRoleArn',
    endpoints: ['exchangeIdentifier'],
  },
  link: {
    routeName: 'createIdentity',
    outputId: 'IdentifierExchangeLinkRoleArn',
    endpoints: ['linkIdentifier'],
  },
  unlink: {
    routeName: 'deleteIdentity',
    outputId: 'IdentifierExchangeUnlinkRoleArn',
    endpoints: ['unlinkIdentifier'],
  },
};
