# CT Plugins: workspace binding

Some plugin backends need a real local checkout of a repo (for example ct-studio plugins read `.agents/skills`, `.config/`, `output/`). A plugin installed from Git lives in the host state dir, so the host binds a separate, user-owned checkout and passes it to the backend as `CT_PLUGIN_WORKSPACE_ROOT`.

## Declaring it

Add `workspaceBinding` to `ct-plugin-repo.json` (one binding shared by every plugin installed from the collection) or to `ct-plugin.json` (a binding for that plugin only; its fields override the collection's field by field).

```json
"workspaceBinding": {
  "label": "ct-studio 仓库",
  "repo": "chancetop/ct-studio",
  "markers": [".agents/skills"],
  "onboarding": "docs/ct-plugins-onboarding.md",
  "cloneDefaultDir": "~/projects"
}
```

- `required` defaults to `true`. A required binding that is unbound or invalid keeps the backend stopped in every activation mode, and the plugin tab shows the host's bind/clone screen instead of the plugin UI. Optional bindings start the backend without the env var.
- `repo` accepts `owner/name`, `host/owner/name`, a Git URL, or a bare `name` (string or array). When omitted for a Git-installed collection, the install URL is used. It is not named `workspace` because `permissions: ["workspace"]` already means the `host.workspace` UI API.
- `markers` are relative paths that must exist in a valid checkout. `onboarding` is a guide inside the bound checkout; when it exists, settings offer to start an agent thread in that checkout that walks the user through it.

## Matching and detection

Remotes are compared by repo name only, so forks, mirrors and SSH host aliases (`git@github-me:me/ct-studio.git`) match; an identical owner/name ranks higher. Markers must also exist. With no `repo`, markers alone decide.

Detection never scans the whole disk: the collection's own local install path (and its Git toplevel), roots bound for sibling scopes, cwds of projects open in the client, then `~/projects`, `~/code`, `~/src`, `~/workspace`, `~/dev`, `~/Developer`, `~/github` to depth 2 without descending into Git checkouts. A valid local install path or a single candidate binds automatically; otherwise the user picks. Clones only run after the user previews the exact `git clone -- <url> <dir>` command and confirms; Git uses the user's own credentials.

Bindings are stored per scope (`repo:<repoKey>`, `local:<path>`, or `plugin:<id>`) in the plugin registry. Binding, rebinding or unbinding restarts the affected backends.
