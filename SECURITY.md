# Security Policy

## Supported versions

| Version | Security fixes |
|---|---|
| 0.10.x (latest: 0.10.10) | Supported |
| Earlier than 0.10.10 | Not supported; please upgrade |

Session Mapper is maintained by one volunteer maintainer. Security fixes target
the latest 0.10.x release and are provided on a best-effort basis. This is not
a bug bounty program.

## Reporting a vulnerability

**Do not open a public issue, discussion, or pull request for a vulnerability.**

1. **Preferred:** use GitHub Private Vulnerability Reporting:
   [open a private report](https://github.com/shanhao1988-eng/dsh-session-mapper/security/advisories/new).
2. **Fallback:** email [shanhao2002@126.com](mailto:shanhao2002@126.com) with the
   subject `[SECURITY] dsh-session-mapper`.

Please include:

- the plugin version (from `package.json`, the changelog, or the plugin page)
  and the DSH version;
- the operating system and how the plugin was installed;
- the affected component (Host or Client) and the security impact;
- minimal reproduction steps or a proof of concept;
- relevant logs or screenshots with secrets removed;
- how you would like to be credited, if at all.

### What to expect

This is a best-effort, single-maintainer project. We aim to acknowledge a report
within **7 days**, but that is not a guaranteed response time, and we cannot
promise a fix or disclosure timeline. We will tell you what we can during
triage, and we may ask for more information. Please keep the report private
until a fix or mitigation has been released and coordinated with you. There is
no bug bounty.

## Scope

In scope are security problems in the code and configuration maintained in this
repository, for example a way to bypass the RPC peer gate, read or write files
beyond the plugin's intended features, or expose credentials through
plugin-generated output.

Out of scope:

- vulnerabilities in DSH itself or its bundled components. Report those through
  the support or security channels of the DSH distribution you use; this
  repository cannot fix them.
- vulnerabilities in the operating system, browser, model provider, or other
  third-party software.
- behavior that is an intended capability described under
  [Known boundaries](#known-boundaries), unless it exceeds what is described
  here.
- reports with no plausible impact on this plugin or its users.

If you are unsure whether something is in scope, report it privately and we
will help route it.

## Known boundaries

These are documented properties of the current design, not claims that a
particular hardening change has shipped. Some are inherent to a local DSH
plugin; others are deliberate trade-offs. Please read them before treating a
behavior as a vulnerability.

### Local process and file permissions

The Host half runs inside the DSH Host process with the same operating-system
user and file permissions as DSH. It reads session data through DSH services
and writes its own data (sidecar files under `$DSH_HOME/session-map/`, settings,
and knowledge documents in the workspace). Installing a plugin is a trust
decision: install only plugins from sources you trust, and review the code if
you need to rely on it in a sensitive environment.

Plugin data is stored in ordinary files and browser storage protected by your
OS account and browser profile, not by plugin-specific encryption. Sidecar and
browser records can include session titles, session IDs, workspace paths, and
read state. Protect those files as you would the rest of your DSH data.

### The plugin does not write session logs

The plugin does not write DSH session logs and does not add session event types.
It reads sessions through `sessionQuery`, and its map state and knowledge
documents live in plugin-owned storage or as workspace Markdown.

### `fs.browse` exposes directory metadata

The file picker used to add existing knowledge calls the Host endpoint
`fs.browse`. That endpoint can list directory metadata outside the workspace:
existing drive roots (or `/`), selected folders, and `.md` files, including
paths, names, kinds, sizes, and modification times. Listings are read-only by
design, do not read file contents, do not follow symbolic links or junctions,
and skip some system, hidden, and dependency directories; the number of
returned entries is capped and truncation is reported.

This metadata exposure is intended so users can pick a local Markdown file. It
is reachable only through the plugin's admitted RPC channel, so anyone who can
use that DSH connection should be treated as able to browse directory metadata
through the picker. Do not expose DSH to untrusted users or networks.

### `knowledge.adopt` can copy external Markdown

Adopting a workspace file is the default. With an explicit
`allowExternal: true` flag, `knowledge.adopt` also accepts an absolute path to
an existing Markdown file outside the workspace, up to 2 MiB, and **copies** it
into the workspace knowledge directory. The original is not moved or modified.
Relative paths and `..` escapes do not unlock external locations, and non-Markdown
files are rejected. The copied document then becomes ordinary knowledge visible
in the workspace and in the plugin's knowledge features.

### RPC relies on DSH admission

`/session-map` is served through DSH's Web server. The plugin registers that
channel through `lib/rpc.js`, relies on DSH's connection layer to admit peers,
and accepts any peer DSH has admitted; it does not implement separate
authentication or its own network listener. The plugin does not make the DSH
web server safe to expose. Do not expose the DSH Web port to untrusted
networks; use DSH's supported authentication and network controls.

### Production acceptance hooks

`window.__dsm_test` and `window.__dsm_model` exist in the **production** browser
bundle. They are functional acceptance and diagnostic surfaces used by the
project's verification scripts. They are not a stable public extension API and
may change between releases. They contain no credentials or secrets and do not
expose the raw Cordis context or the raw connection object. The plugin removes
them when it is disposed.

They are not a separate authentication or isolation boundary: code already
running in the DSH page can call them. Their presence is documented here for
transparency and should be considered when assessing the production attack
surface.

### Logs and generated content

The Client and Host may write diagnostic messages to the browser or Host
console. Those messages can include local paths, session IDs, titles, endpoint
names, or error text. They are not safe to publish unredacted. Before sharing
logs, screenshots, or a reproduction, remove session IDs, absolute paths and
user names, tokens, API keys, credentials, and personal data, or use synthetic
data.

Summaries and generated titles are produced through the DSH model configured by
the user (`ctx.llm`), the same path as normal chat. The plugin does not add
telemetry or its own external requests, but content you ask it to summarize is
sent to that configured model.

## Data handling reminders for reports

- Never send real `.credentials.yaml` files, API keys, tokens, or full DSH home
  directories.
- Prefer a minimal, synthetic reproduction. If real logs are necessary, redact
  them first and send only the relevant lines.
- For a private GitHub report, use the advisory thread for follow-up. For an
  email fallback, use the subject above so the report is easy to find.
