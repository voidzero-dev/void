-- Generation-0 tenant proxy tokens are an HMAC under the root key, which the
-- proxy no longer holds. The API accepts one only while its project's floor is
-- still 0 and a rotation is pending, so queue a rotation for every project
-- whose active or retained Worker still records generation 0. The rotation
-- gives those Workers a generation-1-or-later token and raises the floor.
-- This only inserts job rows, so the previous runtime keeps working and runs
-- the same rotations. Remove the generation-0 code on or after 2027-03-17.
INSERT INTO "project_cleanup_jobs" ("target", "project_id", "kind", "payload", "next_attempt_at")
SELECT 'proxy-token-rotation:' || "projects"."id", "projects"."id", 'proxy-token-rotation',
  jsonb_build_object('phase', 'requested', 'reason', 'generation-zero-retired'), now()
FROM "projects"
WHERE "projects"."status" <> 'deleting'
  AND EXISTS (
    SELECT 1 FROM "deployments"
    WHERE "deployments"."project_id" = "projects"."id"
      AND "deployments"."proxy_token_gen" = 0
      AND ("deployments"."retained" OR "deployments"."id" = "projects"."active_deployment_id")
      AND "deployments"."source" IS DISTINCT FROM 'rollback-lease'
  )
-- A rotation already queued or running ends with every such Worker patched.
ON CONFLICT ("target") DO NOTHING;
