---
description: 'Create a feature flag, change its live default, and add a value to an existing flag.'
outline: deep
---

# Feature Flags {#flags}

## `void flags set` {#void-flags-set}

```
void flags set <key> <value> [--replace-definition]
```

Create a feature flag or change its live default:

```sh
void flags set new-checkout true
```

The first run for a key creates the flag. Later runs change the default without a redeploy, and the flag's targeting rules still apply. [Feature Flags](../../guide/flags.md#roll-out-the-checkout) walks through a rollout.

Use a key of 1–64 letters, digits, underscores, or hyphens. The value is read as JSON when it parses, so `true` sets a boolean, `3` a number, and `'{"columns":3}'` an object. Other text, such as `dark`, sets a string. For a string that looks like JSON, include the double quotes, as in `'"42"'`.

The command updates the project's saved deployment destination, so run it in the project directory. It has no `--project` or `--platform` option.

- **Void platform.** The platform must have feature flags enabled, and the project needs a deployment that imports `void/flags`. Sign in with `void account login` and link the directory with `void project link`.
- **Cloudflare.** Save Cloudflare as the destination with `void init` or `void connect --platform cloudflare`. A one-off `void deploy --platform cloudflare` keeps the previously saved destination. Void updates the Flagship app in the `FLAGS` entry of [`cloudflare.flagship`](../config.md#cloudflare). An API token needs Flagship Write or Flagship App Write.

### Add a value to an existing flag {#add-a-value}

When the flag already has a variation with the value, `void flags set` makes that variation the default. It creates a boolean flag with both `true` and `false`, so either works later. It creates a string, number, or JSON flag with only the value you passed, and a value the flag doesn't have yet stops the command:

```txt
Flag "layout" has no variation with this value. Add it in Flagship or pass --replace-definition to update the full flag. A replacement can overwrite concurrent edits.
```

Add the variation in the Flagship dashboard and run the command again, or pass `--replace-definition`:

```sh
void flags set layout '{"columns":4,"showImages":false}' --replace-definition
```

With this option, Void reads the flag, adds the value as a new variation, such as `v2`, and writes the whole flag back with its targeting rules. An edit made in between, in the dashboard or by another deploy job, is overwritten, so avoid changing the flag elsewhere while the command runs.
