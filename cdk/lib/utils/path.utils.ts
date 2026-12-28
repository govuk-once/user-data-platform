import * as path from 'node:path';

/**
 * The repository root, whatever directory CDK is run from. Use it instead of
 * process.cwd(), which made synth depend on being run from cdk/.
 */
export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

/** Where `pnpm build:lambdas` writes each Lambda bundle (and signed zip). */
export const LAMBDA_BUILD_DIR = path.join(REPO_ROOT, 'build');
