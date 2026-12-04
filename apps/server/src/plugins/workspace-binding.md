# CT Plugins: workspace binding

Some plugin backends need a real local checkout of a repo (for example ct-studio plugins read `.agents/skills`, `.config/`, `output/`). A plugin installed from Git lives in the host state dir, so the host binds a separate, user-owned checkout and passes it to the backend as `CT_PLUGIN_WORKSPACE_ROOT`.

## Frontend SDK behavior

When a plugin has an active binding (`workspaceBinding.status === "bound"` with a non-empty `root`), the host also surfaces it through the plugin's frontend SDK (`createPluginHostSdk`):

- `host.workspace.getSnapshot()` exposes `boundWorkspaceRoot` and sets `defaultProjectId` to the matching registered project in `projects` (if present). Binding changes notify subscribers of `host.workspace.subscribe(...)`.
- `host.threads.start(req)` uses `boundWorkspaceRoot` as the default workspace when neither `req.projectId` nor `req.cwd` is explicitly provided — reusing an existing registered project for that path or registering it automatically. Explicit `projectId` or `cwd` values always take precedence.

## Declaring it

Add `workspaceBinding` to `ct-plugin-repo.json` (one binding shared by every plugin installed from the collection) or to `ct-plugin.json`. Plugin-level fields override the collection's field by field, but only `repo` and `markers` describe a different checkout: a plugin that declares either (or has no collection binding to share) gets its own binding, while one that only sets `required`, `label`, `onboarding` or `cloneDefaultDir` (for example `{ "required": false }`) keeps sharing the collection's. A plugin in a collection can set `"workspaceBinding": false` in `ct-plugin.json` to opt out of the collection's binding completely (it is not included in `affectedPluginIds`, never receives `CT_PLUGIN_WORKSPACE_ROOT`, and is never blocked by workspace binding); `ct-plugin-repo.json` still requires an object declaration.

```json
"workspaceBinding": {
  "label": "ct-studio 仓库",
  "repo": "chancetop/ct-studio",
  "markers": [".agents/skills"],
  "onboarding": "docs/ct-plugins-onboarding.md",
  "cloneDefaultDir": "~/projects"
}
```

- `required` defaults to `true`. A required binding that is unbound or invalid keeps the backend stopped in every activation mode, and the plugin tab shows the host's bind/clone screen instead of the plugin UI. Optional bindings start the backend without the env var and get it once the shared binding is bound. In settings, shared collection bindings are managed centrally under Manage plugins; individual plugin pages only show a lightweight header link once bound (or a binding card if required and unbound/invalid), while plugin-scoped bindings stay on the plugin's own page.
- `repo` accepts `owner/name`, `host/owner/name`, a Git URL, or a bare `name` (string or array). When omitted for a Git-installed collection, the install URL is used. It is not named `workspace` because `permissions: ["workspace"]` already means the `host.workspace` UI API.
- `markers` are relative paths that must exist in a valid checkout. `onboarding` is a guide inside the bound checkout; when it exists, settings offer to start an agent thread in that checkout that walks the user through it.

## Matching and detection

Remotes are compared by repo name only, so forks, mirrors and SSH host aliases (`git@github-me:me/ct-studio.git`) match; an identical owner/name ranks higher. Markers must also exist. With no `repo`, markers alone decide.

Detection never scans the whole disk: the collection's own local install path (and its Git toplevel), roots bound for sibling scopes, cwds of projects open in the client, then `~/projects`, `~/code`, `~/src`, `~/workspace`, `~/dev`, `~/Developer`, `~/github` to depth 2 without descending into Git checkouts. A valid local install path or a single candidate binds automatically; otherwise the user picks. Clones only run after the user previews the exact `git clone -- <url> <dir>` command and confirms; Git uses the user's own credentials.

Bindings are stored per scope (`repo:<repoKey>`, `local:<path>`, or `plugin:<id>`) in the plugin registry. Binding, rebinding or unbinding restarts every running or startup backend in the scope, optional ones included. Earlier builds put any plugin-level declaration in its own `plugin:<id>` scope; on boot, such an entry for a plugin that now shares the collection scope binds the collection if it is still unbound and is then dropped.
