# refactor(cdk): remove the old cross-stack exports (PR 7)

Last of three steps. Stacks have looked shared resources up by name since PR 6, so the CloudFormation exports kept for the changeover can go.

**Merge only after PR 6 is deployed to dev, stag and prod, and nothing imports these exports.** CloudFormation refuses to delete an export that's still imported, so deploying too early fails and rolls back.

## Before merging

Run `check-imports.sh` (in this bundle, not part of the PR) while signed in to each AWS account UDP deploys to. It only reads. It must end with "Safe to deploy PR 7 to this account."

In dev, it may list PR or developer environments last deployed before PR 6: they still import from `dev-vpc`. Redeploy them from an up-to-date branch, or destroy them.

## What changes

- Removes `retainExports()` from VpcStack and MainStack, and the kept bucket export in E2EStack.
- Removes the "temporary" exports of Lambda names and event queue ARNs left from an earlier refactor.
- Adds `cdk/README.md`, on how to share a resource between stacks.
- Adds a test that fails if any template gains a generated export or an import.

## Template changes

Only outputs named `ExportsOutput…` are removed. No resource changes. Named outputs, such as `LambdaSigningProfileName` and `ApiEndpoint`, stay, because pipelines and scripts read some of them.

**Snapshots need updating:** run `pnpm test:cdk -u`, check only `ExportsOutput…` outputs are removed, then run `pnpm test:cdk` again. `stack-behaviour.test.ts` reads the snapshot files, so it can fail on the first run.

## Rolling back

Roll back to PR 6 only. Going back to PR 5 or earlier means deploying PR 6 first, to restore the exports.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
