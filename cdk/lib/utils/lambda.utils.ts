import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import type * as signer from 'aws-cdk-lib/aws-signer';
import type { Construct } from 'constructs';
import { ContextHelper } from './context-helper.js';
import { LAMBDA_BUILD_DIR } from './path.utils.js';

/**
 * Where a Lambda's code comes from: the signed zip that `pnpm sign:lambdas`
 * writes in CI, or, for a local synth without signing, the directory that
 * `pnpm build:lambdas` writes. Code is never bundled at synth time, which
 * would bypass signing and fail the ENFORCE code signing config.
 */
export function lambdaCodePath(sourcePath: string): string {
  // Only the basename, so a sourcePath can't point outside build/.
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
  const buildDir = path.resolve(LAMBDA_BUILD_DIR, path.basename(sourcePath));
  const signedZip = `${buildDir}.zip`;
  return existsSync(signedZip) ? signedZip : buildDir;
}

/** Rejects any Lambda package not signed by the pipeline's signing profile. */
export function createCodeSigningConfig(
  scope: Construct,
  signingProfile: signer.ISigningProfile,
  id = 'CodeSigningConfig',
): lambda.CodeSigningConfig {
  return new lambda.CodeSigningConfig(scope, id, {
    signingProfiles: [signingProfile],
    untrustedArtifactOnDeployment: lambda.UntrustedArtifactOnDeployment.ENFORCE,
  });
}

/**
 * Environment variables every UDP Lambda sets for logging, tracing and
 * metrics: the stack (deployment) it belongs to and its service name.
 */
export function lambdaServiceEnvironment(
  scope: Construct,
  serviceName: string,
): Record<'STACK' | 'SERVICE_NAME' | 'POWERTOOLS_SERVICE_NAME', string> {
  return {
    STACK: ContextHelper.get(scope, 'prefix'),
    SERVICE_NAME: serviceName,
    POWERTOOLS_SERVICE_NAME: serviceName,
  };
}
