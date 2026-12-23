import type { App } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { environmentLongNames, GovUkOnceEnvironments } from '../constants/environment.js';

/**
 * Typed access to the app's context, modelled on identifier-exchange's
 * ContextHelper. Stacks and constructs read the environment and developer ID
 * from here instead of having them passed down as props, and build names with
 * the helpers below instead of repeating the same ternary.
 *
 * The environment comes only from CDK context (`-c env=dev|stag|prod`), never
 * from the shell, so a template synthesised for prod always gets prod
 * settings (removal policies, retention) whatever the shell says.
 */
export interface AppContext {
  environment: GovUkOnceEnvironments;
  /** Isolates a deployment, e.g. `pr-123`, from DEVELOPER_ID. */
  developerId?: string | undefined;
}

/** Values derived from AppContext rather than stored in it. */
export interface DerivedContext {
  isProd: boolean;
  isNotProd: boolean;
  isDev: boolean;
  isNotDev: boolean;
  /** Stag or prod: retained resources, deletion protection, longer retention. */
  isStageOrProd: boolean;
  /** `development`, `staging` or `production`: used in shared SSM paths. */
  longName: string;
  /** `pr-123-dev`, or `dev` without a developer ID: stack IDs and shared parameter paths. */
  prefix: string;
  /** `pr-123-`, or empty without a developer ID. */
  namePrefix: string;
}

/** CDK context keys, where they differ from the AppContext names. */
const CONTEXT_KEYS: Record<keyof AppContext, string> = {
  environment: 'env',
  developerId: 'developerId',
};

const ENVIRONMENTS = new Set<string>(Object.values(GovUkOnceEnvironments));

function readContext<K extends keyof AppContext>(
  scope: Construct,
  key: K,
  required = true,
): AppContext[K] {
  const value = scope.node.tryGetContext(CONTEXT_KEYS[key]) as AppContext[K] | undefined;
  if (required && (value === undefined || value === null || value === '')) {
    throw new Error(`Missing required CDK context key: "${CONTEXT_KEYS[key]}"`);
  }
  return value as AppContext[K];
}

const environmentOf = (scope: Construct): GovUkOnceEnvironments => {
  const environment = readContext(scope, 'environment');
  if (!ENVIRONMENTS.has(environment)) {
    throw new Error(`Unknown environment "${environment}": expected dev, stag or prod`);
  }
  return environment;
};

const developerIdOf = (scope: Construct): string | undefined =>
  readContext(scope, 'developerId', false) || undefined;

const derived: { [K in keyof DerivedContext]: (scope: Construct) => DerivedContext[K] } = {
  isProd: (scope) => environmentOf(scope) === GovUkOnceEnvironments.Prod,
  isNotProd: (scope) => environmentOf(scope) !== GovUkOnceEnvironments.Prod,
  isDev: (scope) => environmentOf(scope) === GovUkOnceEnvironments.Dev,
  isNotDev: (scope) => environmentOf(scope) !== GovUkOnceEnvironments.Dev,
  isStageOrProd: (scope) => {
    const environment = environmentOf(scope);
    return environment === GovUkOnceEnvironments.Prod || environment === GovUkOnceEnvironments.Stag;
  },
  longName: (scope) => environmentLongNames[environmentOf(scope)],
  prefix: (scope) => {
    const developerId = developerIdOf(scope);
    const environment = environmentOf(scope);
    return developerId ? `${developerId}-${environment}` : environment;
  },
  namePrefix: (scope) => {
    const developerId = developerIdOf(scope);
    return developerId ? `${developerId}-` : '';
  },
};

function getContext<K extends keyof AppContext>(scope: Construct, key: K): AppContext[K];
function getContext<K extends keyof DerivedContext>(scope: Construct, key: K): DerivedContext[K];
function getContext(scope: Construct, key: keyof AppContext | keyof DerivedContext): unknown {
  switch (key) {
    case 'environment':
      return environmentOf(scope);
    case 'developerId':
      return developerIdOf(scope);
    default:
      return derived[key](scope);
  }
}

export const ContextHelper = {
  /**
   * Sets the app's context. Call before any stack is created: CDK refuses to
   * change context once a construct has children.
   */
  setAll(app: App, config: AppContext): void {
    for (const [key, value] of Object.entries(config) as [keyof AppContext, unknown][]) {
      if (value !== undefined && value !== '') {
        app.node.setContext(CONTEXT_KEYS[key], value);
      }
    }
  },

  /**
   * Marks a stack as shared by every deployment in its environment (the VPC
   * stack): nothing in it gets the developer ID prefix, even in a developer
   * or PR deployment. Call first thing in the stack's constructor.
   */
  shareAcrossDeployments(stack: Construct): void {
    // An empty string, not undefined: tryGetContext skips undefined and would
    // carry on up to the app's developer ID.
    stack.node.setContext(CONTEXT_KEYS.developerId, '');
  },

  /**
   *   ContextHelper.get(this, 'environment')   // 'dev'
   *   ContextHelper.get(this, 'isStageOrProd')
   *   ContextHelper.get(this, 'prefix')        // 'pr-123-dev', or 'dev'
   *   ContextHelper.get(this, 'longName')      // 'development'
   */
  get: getContext,

  /**
   * The usual resource name, `[<developerId>-]<name>-<environment>`, e.g.
   * `pr-123-udp-data-dev` or `udp-data-prod`.
   */
  resourceName(scope: Construct, name: string): string {
    return `${derived.namePrefix(scope)}${name}-${environmentOf(scope)}`;
  },
};
