# Terraform operations

A JavaScript GitHub Action for Terraform initialization, validation, formatting,
planning, destroy planning, drift detection, apply, destroy, output, show, and TFLint. Each step
runs one operation. Other Terraform commands can be run in explicit raw mode.
It supports Linux, macOS, and Windows runners with Node 24.
Unix runners need `unzip`; Windows runners need `tar`.

## Example

Replace `OWNER/REPOSITORY` with the repository containing this action, and pin
all third-party actions to reviewed commit SHAs in production.

For a standalone, manually triggered example of each operation, see
[examples](examples/). Copy the workflows you need to `.github/workflows/` in
your Terraform repository and update the action reference, working directory,
and credentials. Configure required reviewers for the `terraform-operations`
environment before using the state-dependent examples. Apply and destroy
modify real infrastructure and also require a typed confirmation. These
examples create a new plan rather than applying a previously reviewed saved
plan.

```yaml
name: Terraform checks
on:
  pull_request:
  workflow_dispatch:

permissions:
  contents: read

jobs:
  validate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: OWNER/REPOSITORY/terraform-operation@v1
        with:
          operation: fmt
          working-directory: infrastructure
          args: '["-check", "-recursive"]'
      - uses: OWNER/REPOSITORY/terraform-operation@v1
        with:
          operation: validate
          working-directory: infrastructure
          backend: "false"
      - uses: OWNER/REPOSITORY/terraform-operation@v1
        with:
          operation: lint
          working-directory: infrastructure
      - id: drift
        uses: OWNER/REPOSITORY/terraform-operation@v1
        with:
          operation: drift
          working-directory: infrastructure
          summary: "true"
          pr-comment: "false"
      - if: steps.drift.outputs.drift-detected == 'true'
        run: echo "Terraform detected drift"
```

Provide backend and provider credentials separately, preferably via
short-lived credentials and the relevant cloud login action. Drift and other
state-dependent operations need access to the actual backend and providers.
The `backend: "false"` setting is useful for validation without backend
credentials; it does not connect to remote state. Do not use it to assess
drift or apply changes against a remote backend.

The `drift` operation runs `terraform plan -refresh-only -detailed-exitcode`.
It reports differences between remote objects and state, not ordinary
configuration changes. Terraform exit code 2 sets `drift-detected` to `true`
without failing the step; 0 sets it to `false`; errors fail the step. Configure
a separate workflow policy if detected drift should fail a job.

Set `summary: "true"` on `plan`, `plan-destroy`, `drift`, `apply`, or `destroy`
to include resource addresses and actions in the GitHub step summary. Plans
show proposed changes and detected drift; apply and destroy show planned,
completed, and failed resource actions where reported. A failed operation may
have made partial changes. Output-only changes do not appear in the resource
breakdown. The summary omits attribute values, but resource addresses and
instance keys can themselves contain sensitive information.
Each resource section is collapsed by default and shows its number of action
entries; expand it to see the table. Collapsing does not reduce the summary's
underlying size.

When a summary or PR comment is enabled for these operations, Terraform uses
its JSON UI to produce the report. The log shows Terraform's human-readable event messages and
diagnostics rather than the normal detailed attribute-level plan; disable the
summary and PR comment for the normal Terraform output. Do not pass `-json`
through `args` when either report is enabled. Other operations do not write
summaries.

```yaml
- uses: OWNER/REPOSITORY/terraform-operation@v1
  with:
    operation: plan
    working-directory: infrastructure
    summary: "true"
    pr-comment: "false"
```

For example, a plan summary can look like this:

> ## Terraform plan
>
> <details>
> <summary>Planned changes (4)</summary>
>
> | Action | Resource |
> | --- | --- |
> | create | <code>aws_instance.web</code> |
> | update | <code>aws_security_group.web</code> |
> | delete | <code>aws_instance.legacy</code> |
> | replace | <code>aws_instance.database</code> |
>
> </details>

A drift summary lists changes detected outside Terraform:

> ## Terraform drift
>
> Drift detected.
>
> <details>
> <summary>Detected drift (1)</summary>
>
> | Action | Resource |
> | --- | --- |
> | delete | <code>aws_instance.web</code> |
>
> </details>

An apply or destroy summary can include both planned and completed actions.
If an operation fails, it can also show failed actions, for example:

> ## Terraform apply
>
> **Operation failed** (exit code 1); results may be incomplete.
>
> <details>
> <summary>Planned changes (2)</summary>
>
> | Action | Resource |
> | --- | --- |
> | create | <code>aws_instance.web</code> |
> | delete | <code>aws_instance.legacy</code> |
>
> </details>
>
> <details>
> <summary>Completed changes (1)</summary>
>
> | Action | Resource |
> | --- | --- |
> | create | <code>aws_instance.web</code> |
>
> </details>
>
> <details>
> <summary>Failed resource actions (1)</summary>
>
> | Action | Resource |
> | --- | --- |
> | delete | <code>aws_instance.legacy</code> |
>
> </details>

Sections appear only when Terraform reports corresponding resource events.
When no resource changes are reported, the summary says "No resource changes
reported." A drift check with no differences also says "No drift detected."

## Pull request comments

PR comments are enabled by default for `plan`, `plan-destroy`, `drift`,
`apply`, and `destroy`. Set `pr-comment: "false"` to disable them independently
of `summary`. Other operations skip PR commenting. The action uses the PR from a
`pull_request`, `pull_request_target`, or associated `workflow_run` event.
Otherwise, it looks for an open PR whose source repository and branch match
the current branch (or the source branch of a `workflow_run`). If none is
found, it logs that the comment was skipped; ambiguous matches fail the step.
The action creates a comment or updates its existing `github-actions[bot]`
comment for the same operation and working directory. Changes reported after
an operation or initialization failure are labeled as incomplete. Failures
before initialization, such as a tool download failure, do not update a
comment. Avoid concurrent runs for the same PR, operation, and directory to
prevent duplicate or out-of-order comments.

The action defaults `github-token` to `${{ github.token }}` and
`comment-author` to `github-actions[bot]`. If using a token for a different
account, set `comment-author` to its exact login so subsequent runs find and
update that account's comments. GitHub only permits a token to update its own
comments. Grant `pull-requests: write` for comments and branch lookup:

```yaml
permissions:
  contents: read
  pull-requests: write
```

See [plan-pr-comment.yml](examples/plan-pr-comment.yml) for a complete
example. GitHub normally provides read-only tokens to fork PR workflows, so
commenting from those runs can fail. Do not use `pull_request_target` or
privileged `workflow_run` jobs to execute untrusted PR code. PR comments are
visible to people who can read the PR; although attribute values are omitted,
resource addresses and instance keys can contain sensitive data. API and
permission errors fail the action explicitly.

For changes, review a plan and use protected environments and least-privilege
credentials. Apply and destroy require explicit `auto-approve: "true"`:

```yaml
- uses: OWNER/REPOSITORY/terraform-operation@v1
  with:
    operation: plan
    working-directory: infrastructure
    args: '["-out=tfplan"]'
    pr-comment: "false"
- uses: OWNER/REPOSITORY/terraform-operation@v1
  with:
    operation: apply
    working-directory: infrastructure
    auto-approve: "true"
    args: '["tfplan"]'
    pr-comment: "false"
```

Use `operation: plan-destroy` to preview destruction without changing
resources. It runs `terraform plan -destroy` and accepts the same additional
arguments as `plan`. To save the plan for review and later application:

```yaml
- uses: OWNER/REPOSITORY/terraform-operation@v1
  with:
    operation: plan-destroy
    working-directory: infrastructure
    args: '["-out=destroy.tfplan"]'
    pr-comment: "false"
```

Applying the saved plan with `operation: apply`, `auto-approve: "true"`, and
`args: '["destroy.tfplan"]'` will destroy the planned resources.

Saved plans and Terraform state can contain secrets. Protect them, including
if transferring plans between jobs, and never expose Terraform's JSON output
or unredacted command logs to untrusted users. Pull requests from untrusted
forks must not receive production credentials or be allowed to apply changes.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `operation` | required | `init`, `validate`, `fmt`, `lint`, `plan`, `plan-destroy`, `drift`, `apply`, `destroy`, `output`, `show`, `version`, or `terraform`. |
| `working-directory` | `.` | Terraform root, relative to `GITHUB_WORKSPACE` or an absolute path. |
| `terraform-version` | `latest` | Latest stable Terraform release, or an explicit version. |
| `tflint-version` | `latest` | Latest stable TFLint release, or an explicit version. |
| `install-terraform` | `true` | Set to `false` to use Terraform on `PATH`. |
| `install-tflint` | `true` | Set to `false` to use TFLint on `PATH`. |
| `terraform-download-url` | empty | HTTPS URL of a Terraform ZIP; requires `terraform-sha256`. |
| `terraform-sha256` | empty | Expected SHA-256 digest for the Terraform ZIP. |
| `tflint-download-url` | empty | HTTPS URL of a TFLint ZIP; requires `tflint-sha256`. |
| `tflint-sha256` | empty | Expected SHA-256 digest for the TFLint ZIP. |
| `ca-certificate` | empty | Path to a PEM CA bundle; relative paths are resolved from `GITHUB_WORKSPACE`. |
| `auto-init` | `true` | Run init before validate, plan, plan-destroy, drift, apply, destroy, output, and show. |
| `backend` | `true` | Set `false` to pass `-backend=false` to init. |
| `init-args` | `[]` | JSON array of extra init arguments, such as `["-lockfile=readonly"]`. |
| `args` | `[]` | JSON array of extra arguments for the selected operation. |
| `auto-approve` | `false` | Must be `true` for non-interactive apply or destroy. |
| `allow-raw` | `false` | Must be `true` to run a raw `terraform` operation. |
| `summary` | `false` | Add resource changes for plan, plan-destroy, drift, apply, and destroy to the step summary. |
| `pr-comment` | `true` | Create or update a PR comment with the resource report for plan, plan-destroy, drift, apply, and destroy; skipped for other operations. |
| `github-token` | `${{ github.token }}` | Token for PR lookup and commenting; requires pull request write permission. |
| `comment-author` | `github-actions[bot]` | Login whose matching comment can be updated; set this when using another token identity. |

`init-args` also applies to the explicit `init` operation; `args` is appended
after it. Arguments are passed directly, without shell interpolation. `fmt`
modifies files unless `-check` is supplied. TFLint plugins can be initialized
in a separate `lint` step with `args: '["--init"]'`.

For other commands, such as `state`, `import`, or `workspace`, use
`operation: terraform`, `allow-raw: "true"`, and the complete Terraform
argument array, for example `args: '["state", "list"]'`. Raw mode does not
automatically initialize or add operation-specific flags and can bypass the
named apply/destroy approval guard. Treat it as privileged; you are
responsible for initialization, arguments, and approval.

Tools are installed only when needed: TFLint for `lint` and Terraform for
other operations. By default, the action resolves the latest stable Terraform
release using HashiCorp Checkpoint and the latest stable TFLint release using
the GitHub releases API. Resolution happens on every installation and requires
access to those services; the GitHub API may rate-limit unauthenticated requests.
No older version is used as a fallback if lookup fails. Pin explicit versions
for reproducible runs, especially when saving a plan for a later apply.

Custom download URLs take precedence over the version input and do not query
the public release services; ensure the archive contains the version you
intend to install. Custom URLs must point to a platform-appropriate ZIP
containing `terraform` or `tflint` at its root (with `.exe` on Windows). Use
the digest of that exact archive, obtained through a trusted channel. For
official releases without a supplied digest, the action retrieves the
publisher's checksum list over HTTPS; it does not verify its signature. Pin
your own digest for stronger supply-chain assurance. HTTPS redirects are
allowed, but URLs with embedded credentials and non-HTTPS URLs are rejected.
The Node download client does not configure proxy settings itself.

The CA bundle augments Node's trusted roots for downloads and is passed to
child processes through `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, and
`REQUESTS_CA_BUNDLE`. Provider and backend clients may use their own trust
configuration or the operating system trust store. This is a CA bundle, not a
client certificate or private key. Configure provider mirrors and private
registries separately using Terraform's CLI configuration and environment.

## Outputs

| Output | Description |
| --- | --- |
| `drift-detected` | `true` or `false` after a successful drift operation; otherwise empty. |
| `exit-code` | The selected operation's exit code; drift can report `2` on success. |

## Development

Run `node --test` from this directory. The integration test uses Terraform on
`PATH` and a temporary local state; it skips if Terraform is unavailable.

To publish a release, run the **Release** workflow from the Actions tab,
select `main`, and enter a version such as `v1.2.3` or `v1.2.3-rc.1`.
After tests pass, the workflow tags the tested commit and creates a GitHub
release. Pushing a tag does not trigger a release.
