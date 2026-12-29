---
description: 'Disable a platform without deleting its data, or uninstall it and remove its Cloudflare resources.'
outline: deep
---

# Disable and Uninstall

If you used the Void browser installer, [restore your installation records](./maintenance.md#browser-installations) before running these commands. Selecting **Finish** in the installer leaves the platform running.

To pause a platform without removing its data:

```sh
void platform disable [id] --plan
void platform disable [id]
```

Disabled platforms reject application traffic while retaining domains and routes. The platform API also rejects requests, so CLI commands that use it, including login and deploy, fail until you enable the platform again. Only the administrator status page at `<api-url>/admin/status` and administrator sign-in stay available. Repair and upgrade preserve that state.

Enabling redeploys the platform Workers from the selected runtime, verifies them, and then restores traffic. Pass `--runtime <path>` to enable with a custom platform build:

```sh
void platform enable [id] --plan
void platform enable [id]
```

Add `--yes` to commands that make changes in a non-interactive shell.

While disabled, the platform retries queue batches after five minutes instead of delivering them to apps. Queue retention and retry limits still apply. For a long pause, plan a dead-letter queue or another way to recover messages.

## Uninstall

Preview removal before applying it:

```sh
void platform uninstall [id] --plan
void platform uninstall [id]
```

Uninstall stops platform traffic. It removes Queues that no remaining platform Worker uses and lists what’s left in your account. By default, that includes Workers and their Queues, KV, R2, Hyperdrive, the dispatch namespace, AI Gateway, DNS records, routes, custom domains, and Access resources.

The DNS records and Workers routes of [separate domains](./domains.md#project-domain) also stay. To let Void delete them, remove each domain from its project before you uninstall, and wait up to 75 minutes.

Your zones, adopted resources, and external PostgreSQL database stay in your account, even with `--purge-resources`. Use a new empty database if you install again. For email, `--purge-resources` removes only the rules that send mail to the platform.

When uninstall finishes, the record of what was kept stays at `~/.void/platforms/<account-id>/<installation-id>.json`. Without `--purge-data`, the encrypted credentials file `<installation-id>.recovery.enc` next to it is kept too. Delete both once you have finished the manual cleanup below.

To also remove eligible data resources owned by the installer:

```sh
void platform uninstall [id] --purge-data
```

Even with `--purge-data`, Void retains Workers, the Queues they use, R2, AI Gateway, DNS records, routes, custom domains, Access resources, adopted resources, external PostgreSQL, and zones. Review those in the Cloudflare dashboard if you want to remove them, or use `--purge-resources`.

### Remove everything Void created

Start with `--plan` to see which resources Void will delete, in order, and which it will keep. Review that list before running the second command.

```sh
void platform uninstall [id] --purge-resources --plan
void platform uninstall [id] --purge-resources
```

`--purge-resources` includes `--purge-data`. For resources the installation created, the plan also covers:

- Platform Workers and Queues, application Workers left in the dispatch namespace, and `workers.dev` forwarding Workers left by deleted apps.
- The R2 bucket and its objects, and the AI Gateway.
- The platform DNS record, Worker routes, custom domains, Access applications, and service tokens.

For example, if you deleted the AI Gateway and created another with the same name, check the list of resources Void will keep. Void keeps the replacement when Cloudflare reports that it was created after installation.

If you enabled [security audits](/guide/platform/administration/security-audits), even a standard uninstall removes the scanner Worker, its container applications and registry images, the scan copy namespace and its sandbox Worker, and leftover scan copies. The CLI lists scanner resources owned by another installation and leaves them in place.

Scan data stays under `security-scans/` in the platform R2 bucket. To remove it, empty the bucket or use `--purge-resources` to delete the bucket. Deleting an individual project also deletes its findings and scan data.

If the platform sends email, it first deletes the Email Routing rules in the sender domain's zone that send mail to the platform email gateway Worker, and resets such a catch-all rule to drop mail. It leaves Email Routing enabled and keeps the sender domain's MX, SPF, and DKIM records.

It never removes zones, adopted resources, external PostgreSQL, other Email Routing settings, Analytics Engine datasets, Access policies or identity providers you chose, or API tokens. Revoke the API tokens you created for the platform afterward.

Before making changes, `--purge-resources` checks that no projects remain and that it can read the resources it plans to delete. Delete any projects with `void project delete <name>` first.

Deleting a project can leave work for the running platform, such as emptying its [storage bucket](/guide/storage#deleting-a-project), [Artifacts](/guide/artifacts) namespace or [AI Search](/guide/ai-search) namespace, or retrying a deletion Cloudflare refused. Only the platform can finish it, so `--purge-resources` also waits until none is pending. It lists the kinds of work left, how many of each, and the last error. Most finishes within minutes. After someone deletes a [custom domain](./domains.md#custom-domain-routes) or a project that has one, or removes the [separate domain](./domains.md#project-domain) of a project, it takes up to 75 minutes, listed as [`custom-domain-route` or `project-domain`](#custom-domain-route-jobs). Emptying a large bucket or Artifacts namespace can take an hour or more. A bucket with an unfinished multipart upload, listed as `cf-resource`, waits about a week until Cloudflare discards the upload. A disabled platform doesn't do this work, so run `void platform enable <installation-id>` first. Rerun the same command once it is done. To uninstall without waiting, delete those Cloudflare resources yourself, remove their rows from the `project_cleanup_jobs` table, then rerun.

Set `CLOUDFLARE_API_TOKEN` to a token with the Edit permissions listed by `--plan`. Browser login cannot delete DNS records or Access resources. Access resources in a separate identity account need permissions in that account; email-enabled platforms also need **Zone → Email Routing Rules → Edit** for the sender domain's zone.

The read checks cannot verify Edit permissions. If a deletion is denied, uninstall may have already disabled traffic or removed resources. Update the token permissions and rerun the command to resume.

If a route, custom domain, DNS record, or Access resource no longer matches what the installation recorded, for example a route that now sends traffic to another Worker, it is kept and listed with the reason, and uninstall continues. Do not run `--purge-resources` while someone else is changing the platform's Workers, routes, or custom domains: a change made after Void checks a resource and before it deletes it is not detected.

If Cloudflare refuses a deletion, for example because a Worker you created yourself still sends logs to the platform tail Worker, uninstall stops and names the resource. Fix it, then rerun the same command to continue.

If a plain or `--purge-data` uninstall stopped before it finished, rerun it with `--purge-resources` to also delete what it kept. Once an uninstall finishes, use the manual steps below instead.

### Check the routes of deleted domains yourself {#custom-domain-route-jobs}

After someone deletes a custom domain or removes the [separate domain](./domains.md#project-domain) of a project, the platform checks once more that its Workers routes and DNS records are gone. Until then, `void platform uninstall --purge-resources` fails, and so does a rollback to a release that doesn't create them. The platform does the check within 75 minutes. If Cloudflare refuses a deletion, the platform tries again every hour, and the error shows Cloudflare's reason.

Some platforms never do the check: one that you rolled back to an older release right after a domain was deleted, one that is disabled, or one that doesn't work after an upgrade. Upgrade, enable or repair the platform to let it finish. If you can't, do the check yourself. Make sure that nobody removes a domain while you do it.

1. Connect to the platform's PostgreSQL database and list the domains:

   ```sql
   SELECT kind, payload->>'hostname' AS domain, last_error
   FROM project_cleanup_jobs
   WHERE kind IN ('custom-domain-route', 'project-domain')
     AND NOT EXISTS (SELECT 1 FROM domains WHERE id = payload->>'assignment');
   ```

   The last line leaves out separate domains that a project still has.

2. In Cloudflare, delete what is left of each domain. Skip a domain that a project has again, and keep routes that go to a Worker of yours.
   - **`custom-domain-route`:** in the platform's zone, the Workers route `<domain>/*`.
   - **`project-domain`:** in the zone of that domain, the Workers routes `<domain>/*` and `*.<domain>/*`, and the DNS records for `<domain>` and `*.<domain>` whose comment starts with `Void project domain`.
3. Remove the checks from the database:

   ```sql
   DELETE FROM project_cleanup_jobs
   WHERE kind IN ('custom-domain-route', 'project-domain')
     AND NOT EXISTS (SELECT 1 FROM domains WHERE id = payload->>'assignment');
   ```

Then run the rollback or uninstall again.

### Remove retained resources

After an uninstall without `--purge-resources`, Cloudflare refuses to delete a resource while a platform Worker still uses it. In the Cloudflare dashboard, remove what is left in this order, skipping anything already gone:

1. Delete the platform DNS record, Worker routes, and custom domains. For each [separate domain](./domains.md#project-domain) of a project, also delete the DNS records and Workers routes for the domain and `*.<domain>`.
2. If the platform sends email, open **Email Routing** for the sender domain's zone. Delete the routing rules and any catch-all rule that send mail to the platform email gateway Worker. Then remove the sender subdomain from Email Routing, or disable Email Routing if you enabled it only for the platform.
3. Open each platform Queue and remove the platform API Worker from its consumers.
4. If you installed with `--workers-dev`, delete the app forwarding Workers first. Their names start with `void-` followed by the last 12 characters of the installation ID. Cloudflare can then delete the dispatch Worker. Delete the platform Workers, keeping the tail Worker (its name ends in `-tail`) for step 7.
5. Delete the platform Queues.
6. Delete the application Workers in the dispatch namespace, then delete the namespace.
7. Delete the tail Worker. Cloudflare refuses while other Workers still send logs to it.
8. Delete the platform KV namespaces and Hyperdrive configuration.
9. Empty the R2 bucket, then delete it.
10. Delete the AI Gateway.

If installation configured Cloudflare Access, the uninstall plan lists its recorded applications and service tokens with their ownership and IDs. Review them in Zero Trust after uninstall. Remove installer-created resources only when nothing else uses them; resources connected from an existing company setup remain under their owner's control.

Uninstall does not remove the applications created for [project Zero Trust](/guide/platform/administration/zero-trust). While Zero Trust is enabled or still has Access applications, uninstall and `--plan` stop before any change and list those applications. Run `void platform zero-trust disable` first. Uninstall reads this from the installation database, so it also stops when the database cannot be reached.

If the installation database is permanently lost, [remove its Cloudflare resources manually](#remove-retained-resources). Once cleanup is complete, delete the local record at `~/.void/platforms/<account-id>/<installation-id>.json` and its sibling `<installation-id>.recovery.enc` and `<installation-id>.secrets.enc` files. These files contain installation metadata and encrypted credentials; deleting them leaves Cloudflare resources in place.

If no platform user exists yet, for example because first administrator setup did
not finish, nobody can run `zero-trust disable`. Uninstall then turns off project
Zero Trust and deletes its applications itself. Run it on the computer that installed
the platform. If the uninstall asks you to, update an older platform runtime first.
